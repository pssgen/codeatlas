export interface Client { send(msg: string): void }
export class Http implements Client {
  constructor(private log: Logger) {}
  send(msg: string) { this.log.write(msg) }
}
export class Logger { write(m: string) {} }
export const handlers = { write() {}, open: () => write() }
export default function connect(): Http { return new Http(new Logger()) }
