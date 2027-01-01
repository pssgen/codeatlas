import connect, { Http as H } from '@/api'
export { Logger } from './api'
export const run = (r: H) => {
  const items = [1].map((r) => r + 1)
  const helper = () => r.send('x')
  helper()
  connect().send('y')
}
