import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Keep macOS Cocoa paths and Firefox profile paths in the same disposable home.
export function browserOptions(name, dir) {
	if (name === 'chromium' && process.env.CHROME_BIN)
		return { executablePath: process.env.CHROME_BIN };
	if (name !== 'firefox' || process.platform !== 'darwin') return {};
	const home = join(dir, 'firefox');
	// Otherwise macOS adds a deny-delete ACL when creating these folders.
	for (const path of ['Downloads', 'Documents', 'Library/Application Support'])
		mkdirSync(join(home, path), { recursive: true });
	const tmp = join(home, 'tmp');
	mkdirSync(tmp, { recursive: true });
	return { env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, TMPDIR: tmp } };
}
