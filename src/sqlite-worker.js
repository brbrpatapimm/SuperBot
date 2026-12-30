import { parentPort, workerData } from 'node:worker_threads';
import { SessionStore } from './sessions.js';

const store = new SessionStore(workerData);
parentPort.postMessage({ initial: store.all() });
parentPort.on('message', ({ seq, id, state, close }) => {
  if (close) {
    store.close();
    parentPort.close();
    return;
  }
  try {
    store.save(id, state);
    parentPort.postMessage({ seq });
  } catch (error) {
    parentPort.postMessage({ seq, error: { message: error.message, code: error.code } });
  }
});