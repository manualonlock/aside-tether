# Changelog

## Unreleased

- `aside-tether stop` and `aside-tether uninstall` stop every bridge started with this state dir (`~/.aside-tether`, or `TETHER_HOME`), not only the first one: the login service and every `aside-tether start`, whatever its port. The output has one line per bridge with its PID and port. If a bridge is still running afterwards, the command names its PID and port and exits with 1; `uninstall` then keeps the state dir. A bridge you run next to the service on purpose (another port, same state dir) is stopped as well: give it its own `TETHER_HOME` to keep it apart.
- Each bridge now writes its own PID file, `bridge-<port>.pid`, in the state dir. The shared `bridge.pid` of 0.5.0 is no longer written. It is still read, so a 0.5.0 bridge that is still running is stopped too. The other way round does not work: the `stop` of 0.5.0 does not see the new files and reports "not running" for a newer bridge.
- A running bridge never writes its PID file again after startup, so a state dir that was removed (by `uninstall` or by hand) stays removed.
- The PID file is written in one step (temp file, then rename): a reader no longer sees an empty file while a bridge starts.
