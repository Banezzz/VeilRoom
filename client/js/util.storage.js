// Keep the last known preferences if storage becomes inaccessible mid-session.
// Never read stale persisted values back over changes made in memory.
const memory = new Map();
let memoryOnly = false;

function useMemory() {
	if (memoryOnly) return;
	memoryOnly = true;
	if (typeof window !== 'undefined') window.dispatchEvent(new Event('veilroom:memory-only'));
}

export function isMemoryOnly() {
	return memoryOnly;
}

export function readPreference(key) {
	if (!memoryOnly) {
		try {
			const value = globalThis.localStorage.getItem(key);
			memory.set(key, value);
			return value;
		} catch {
			useMemory();
		}
	}
	return memory.get(key) ?? null;
}

// The relay client owns the in-memory public key. Only preferences need a mirror.
export function persistItem(key, value) {
	if (memoryOnly) return false;
	try {
		if (value === null) globalThis.localStorage.removeItem(key);
		else globalThis.localStorage.setItem(key, value);
		return true;
	} catch {
		useMemory();
		return false;
	}
}

export function writePreference(key, value) {
	memory.set(key, value);
	persistItem(key, value);
}
