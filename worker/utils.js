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

// Never retain or forward message arguments, client identifiers or raw errors.
export function logEvent(_source, _message, level) {
	if (level === 'error') console.log('VeilRoom relay error');
}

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
