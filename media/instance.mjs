import { parentPort, workerData } from 'node:worker_threads';
import { forwarding } from './sfu.mjs';
import { feeds } from './fanout.mjs';

const send = (message, ports) => parentPort.postMessage(message, ports);
const sfu = forwarding({
	...workerData,
	removed: (removed) => send({ removed }),
	acquire: feeds((source, port) => send({ source, port }, [port])),
});

parentPort.on('message', async ({ job, msg, id, port }) => {
	if (port) {
		try {
			sfu.publish(msg, port);
		} catch {
			port.close();
		}
		return;
	}
	try {
		send({ job, value: await sfu.handle(msg, id) });
	} catch {
		send({ job, error: true });
	}
});
send({ ready: true });
