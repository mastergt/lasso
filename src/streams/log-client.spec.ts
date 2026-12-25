import { readFileSync } from 'fs';
import { join } from 'path';
import { runInNewContext } from 'vm';

describe('Browser log output', () => {
  it('inserts received log messages as text rather than HTML', () => {
    const handlers: Record<string, (value: unknown) => void> = {};
    const prepend = jest.fn();
    const element = {
      hide: jest.fn(),
      click: jest.fn(),
      on: jest.fn(),
      val: () => '1',
      children: () => ({ length: 0 }),
      prepend,
      text: (value: unknown) => ({ textContent: String(value) }),
    };
    const socket = {
      emit: jest.fn(),
      on: (event: string, callback) => {
        handlers[event] = callback;
      },
    };
    const io = jest.fn(() => socket);
    runInNewContext(
      readFileSync(join(__dirname, '../../assets/js/streamlogs.js'), 'utf8'),
      {
        $: () => element,
        io,
        document: { querySelector: () => ({ content: 'csrf-token' }) },
        window: { addEventListener: jest.fn() },
        console,
      },
    );
    expect(io).toHaveBeenCalledWith({
      transports: ['websocket'],
      auth: { csrfToken: 'csrf-token' },
    });
    handlers.connect(undefined);
    expect(socket.emit).toHaveBeenCalledWith('stream', { number: '1' });
    const attack = '<img src=x onerror=alert(1)>';
    handlers.log(attack);
    expect(prepend).toHaveBeenCalledWith({ textContent: attack });
  });
});
