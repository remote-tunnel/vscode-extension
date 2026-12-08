/** The part before `+` in `vscode-remote://vstunnel+<name>/...`. */
export const AUTHORITY_PREFIX = 'vstunnel';

// VS Code uses the authority as a case-insensitive key internally, so names are
// restricted to lowercase.
const NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidName(name: string): boolean {
	return NAME_PATTERN.test(name);
}

export function buildAuthority(name: string): string {
	if (!isValidName(name)) {
		throw new Error(`invalid target name ${JSON.stringify(name)}: only lowercase letters, digits and hyphens are allowed`);
	}
	return `${AUTHORITY_PREFIX}+${name}`;
}

/** Extracts the target name from `vstunnel+<name>`; throws if the format is wrong. */
export function parseAuthority(authority: string): string {
	const plus = authority.indexOf('+');
	if (plus === -1 || authority.slice(0, plus) !== AUTHORITY_PREFIX) {
		throw new Error(`not a ${AUTHORITY_PREFIX} authority: ${JSON.stringify(authority)}`);
	}
	const name = authority.slice(plus + 1);
	if (!isValidName(name)) {
		throw new Error(`invalid target name in authority: ${JSON.stringify(name)}`);
	}
	return name;
}
