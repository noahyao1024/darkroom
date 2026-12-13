// In-process event bus feeding the SSE stream (design §4: snapshot, state, job, token, asset; §13: post).
import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(100);

export function emit(type, data) {
  bus.emit('event', { type, data });
}
