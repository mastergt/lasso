use super::*;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

fn millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: u64,
    pub uri: String,
    pub at: u64,
    pub active: bool,
    pub available: bool,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    finished_at: u64,
}
impl Task {
    fn key(&self) -> (u64, u64, &str) {
        (self.id, self.at, &self.uri)
    }
    fn finish(&mut self, status: &str) {
        self.status = Some(status.to_owned());
        self.finished_at = millis();
    }
}
pub struct Calendar {
    boot: u64,
    tasks: Vec<Task>,
}
impl Default for Calendar {
    fn default() -> Self {
        Self {
            boot: millis(),
            tasks: Vec::new(),
        }
    }
}
impl Calendar {
    pub fn snapshot(&self) -> Value {
        json!(self.tasks)
    }
    pub fn results(&self) -> Vec<&Task> {
        self.tasks.iter().filter(|t| t.status.is_some()).collect()
    }
    pub fn restore(&mut self, value: Value) {
        self.tasks = serde_json::from_value(value).unwrap_or_default();
    }
    pub fn paused(&self, id: u64) -> bool {
        self.tasks.iter().any(|t| {
            t.id == id
                && matches!(
                    t.status.as_deref(),
                    Some("requested" | "started" | "priority" | "failed")
                )
        })
    }
    // Nest sends only pending tasks. Keep receipts until the matching
    // configuration change has actually been committed by the controller.
    pub fn sync(&mut self, value: &Value) -> io::Result<bool> {
        let mut next: Vec<Task> = serde_json::from_value(value.clone())?;
        if next
            .iter()
            .any(|t| t.id == 0 || t.at == 0 || t.status.is_some() || t.finished_at != 0)
        {
            return Err(invalid());
        }
        next.sort_by_key(|t| (t.at, t.id));
        if next
            .windows(2)
            .any(|p| p[0].at == p[1].at && p[0].id == p[1].id)
        {
            return Err(invalid());
        }
        let old: BTreeMap<_, _> = self.tasks.iter().map(|t| (t.key(), t)).collect();
        let received = millis();
        for t in &mut next {
            match old.get(&t.key()) {
                Some(done) if done.status.is_some() => *t = (*done).clone(),
                // Importing an old configuration must never fire a late task.
                None if t.at <= received => t.finish("expired"),
                _ => {}
            }
        }
        if json!(next) == self.snapshot() {
            return Ok(false);
        }
        self.tasks = next;
        Ok(true)
    }
}

#[test]
fn late_import_is_expired_and_cannot_replay_an_acknowledged_switch() {
    let mut book = Calendar::default();
    let mut tasks = json!([{"id":7,"at":millis()-1,"uri":"a","active":true,"available":true}]);
    assert!(book.sync(&tasks).unwrap());
    assert_eq!(book.results()[0].status.as_deref(), Some("expired"));
    tasks[0]["at"] = json!(millis() + 50000);
    assert!(book.sync(&tasks).unwrap());
    assert!(book.results().is_empty());
    book.tasks[0].finish("started");
    assert!(!book.sync(&tasks).unwrap());
    assert!(book.paused(7));
    let mut restored = Calendar::default();
    restored.restore(book.snapshot());
    assert!(!restored.sync(&tasks).unwrap());
    assert!(restored.paused(7));
    assert!(restored.sync(&json!([])).unwrap());
    assert!(!restored.paused(7));
}

pub fn tick(state: &Shared, lock: &Rc<Mutex<()>>, store: &Rc<recovery::Store>) {
    let current = millis();
    if !state
        .borrow()
        .calendar
        .tasks
        .iter()
        .any(|t| t.status.is_none() && t.at <= current)
    {
        return;
    }
    let (state, lock, store) = (state.clone(), lock.clone(), store.clone());
    tokio::task::spawn_local(async move {
        let Ok(_guard) = lock.try_lock() else { return };
        let task = {
            let s = state.borrow();
            let Some(t) = s.calendar.tasks.iter().find(|t| {
                t.at <= millis()
                    && t.status.is_none()
                    && (!t.active
                        || s.streams.contains_key(&t.id)
                        || t.at < s.calendar.boot
                        || millis().saturating_sub(t.at) >= 60000)
            }) else {
                return;
            };
            t.clone()
        };
        let outcome = {
            let s = state.borrow();
            if task.at < s.calendar.boot || millis().saturating_sub(task.at) > 60000 {
                "expired"
            } else if let Some(c) = s.streams.get(&task.id) {
                c.schedule_outcome(&task.uri)
            } else if !task.active {
                if task.available {
                    "priority"
                } else {
                    "unavailable"
                }
            } else {
                "failed"
            }
        };
        let set = |status: Option<&str>| {
            let mut s = state.borrow_mut();
            if let Some(t) = s.calendar.tasks.iter_mut().find(|t| t.key() == task.key()) {
                if let Some(value) = status {
                    t.finish(value)
                } else {
                    *t = task.clone()
                }
            }
        };
        set(Some(outcome));
        // Consume before side effects: a crash can leave "requested", never
        // a second automatic restart for the same (channel, URI, time).
        if store.save(&state, None).await.is_err() {
            set(None);
            return;
        }
        if matches!(outcome, "priority" | "requested")
            && state.borrow().streams.contains_key(&task.id)
        {
            let ok = process::scheduled(&state, task.id, &task.uri, outcome == "requested").await;
            set(Some(if !ok {
                "failed"
            } else if outcome == "requested" {
                "started"
            } else {
                "priority"
            }));
            let _ = store.save(&state, None).await;
        }
        eprintln!(
            "lasso-core: processed scheduled input for channel {}",
            task.id
        );
    });
}
