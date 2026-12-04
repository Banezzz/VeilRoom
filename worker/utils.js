export const MAX_WS_MESSAGE_BYTES = 512 * 1024;

export const generateClientId = () => {
	try {
		const bytes = new Uint8Array(8);
		crypto.getRandomValues(bytes);
		let hex = '';
		for (const byte of bytes) {
			hex += byte.toString(16).padStart(2, '0');
		}
		return hex;
	} catch (error) {
		logEvent('generateClientId', error, 'error');
		return null;
	}
};

export const logEvent = (source, message, level, debugEnabled = false) => {
	if (level !== 'debug' || debugEnabled === true) {
		const date = new Date();
		const dateString =
			date.getFullYear() +
			'-' +
			('0' + (date.getMonth() + 1)).slice(-2) +
			'-' +
			('0' + date.getDate()).slice(-2) +
			' ' +
			('0' + date.getHours()).slice(-2) +
			':' +
			('0' + date.getMinutes()).slice(-2) +
			':' +
			('0' + date.getSeconds()).slice(-2);

		console.log(
			'[' + dateString + ']',
			level ? level.toUpperCase() : 'INFO',
			source + (message ? ':' : ''),
			message ? message : ''
		);
	}
};

export const getTime = () => {
	return new Date().getTime();
};

export const isString = (value) => {
	return Boolean(value && Object.prototype.toString.call(value) === '[object String]');
};

export const isArray = (value) => {
	return Boolean(value && Object.prototype.toString.call(value) === '[object Array]');
};

export const isObject = (value) => {
	return Boolean(value && Object.prototype.toString.call(value) === '[object Object]');
};
