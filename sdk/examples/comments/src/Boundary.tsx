import { Component, type ReactNode } from 'react';

/**
 * Keeps a fault in the comments from taking the page along. The hooks do not throw what
 * flux answers, which is in their `error`; this is for a missing provider or a mistake in drawing.
 */
export class Boundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
	override state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	override componentDidCatch(error: unknown) {
		console.error('comments', error); // or tell whoever collects errors
	}

	override render() {
		return this.state.failed ? this.props.fallback : this.props.children;
	}
}
