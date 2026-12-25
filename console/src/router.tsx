import { type AnchorHTMLAttributes, type MouseEvent, type ReactNode, useSyncExternalStore } from 'react';

// What this needs of a router: where the page is, and going elsewhere.

const moved = new Set<() => void>();

function subscribe(fn: () => void) {
	moved.add(fn);
	window.addEventListener('popstate', fn);
	return () => {
		moved.delete(fn);
		window.removeEventListener('popstate', fn);
	};
}

export function navigate(to: string, { replace = false } = {}) {
	if (replace) window.history.replaceState(null, '', to);
	else {
		window.history.pushState(null, '', to);
		window.scrollTo?.(0, 0);
	}
	for (const fn of moved) fn();
}

export function usePath(): string {
	return useSyncExternalStore(subscribe, () => window.location.pathname);
}

/** The query of the address, and how to change some of it. Empty takes a name out. */
export function useSearch(): [URLSearchParams, (change: Record<string, string>) => void] {
	const search = useSyncExternalStore(subscribe, () => window.location.search);
	return [
		new URLSearchParams(search),
		(change) => {
			const q = new URLSearchParams(window.location.search);
			for (const [k, v] of Object.entries(change)) v ? q.set(k, v) : q.delete(k);
			navigate(`${window.location.pathname}${q.size ? `?${q}` : ''}`, { replace: true });
		},
	];
}

interface LinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
	to: string;
	children: ReactNode;
}

export function Link({ to, children, ...rest }: LinkProps) {
	return (
		<a
			{...rest}
			href={to}
			onClick={(e: MouseEvent<HTMLAnchorElement>) => {
				rest.onClick?.(e);
				if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
				e.preventDefault();
				navigate(to);
			}}
		>
			{children}
		</a>
	);
}
