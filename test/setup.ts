// Случайный импорт рабочего модуля должен завершить тест ошибкой до доступа
// к .env, db.json, файловому логгеру или реальным дочерним процессам.
jest.mock('../src/config/config.service', () => ({
  ConfigService: class {
    constructor() {
      throw new Error('Use an explicit configuration stub in tests');
    }
  },
}));

jest.mock('../src/db/db.service', () => ({
  DbService: class {
    constructor() {
      throw new Error('Use the in-memory database in tests');
    }
  },
}));

jest.mock('../src/logger/logger.service', () => ({
  LoggerService: class {
    constructor() {
      throw new Error('Use the logger stub in tests');
    }
  },
}));

// Авторизация в CRUD HTTP-тестах заменяется guard-заглушкой.
// Реальный AuthService подключать только в отдельных тестах авторизации.
jest.mock('../src/auth/auth.service', () => ({
  AuthService: class {
    constructor() {
      throw new Error('Use an explicit authentication stub in CRUD tests');
    }
  },
}));

jest.mock('child_process', () => {
  const forbidden = () => {
    throw new Error('Real child processes are forbidden in tests');
  };
  return {
    spawn: jest.fn(forbidden),
    exec: jest.fn(forbidden),
    execFile: jest.fn(forbidden),
    fork: jest.fn(forbidden),
    spawnSync: jest.fn(forbidden),
    execSync: jest.fn(forbidden),
    execFileSync: jest.fn(forbidden),
  };
});

jest.mock('node:child_process', () => jest.requireMock('child_process'));

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});
