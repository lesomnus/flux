// What the server says comes when it comes, and not inside of an `act()`.
const { error } = console;
console.error = (...args: unknown[]) => {
	if (!String(args[0]).includes('not wrapped in act(')) error(...args);
};
