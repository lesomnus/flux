import { Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyTheme } from './app.tsx';
import { t } from './i18n/index.ts';
import { Start } from './start.tsx';
import './style.css';

/** A page that broke says so, rather than nothing at all. */
class Broken extends Component<{ children: ReactNode }, { error?: Error }> {
	override state: { error?: Error } = {};
	static getDerivedStateFromError(error: Error) {
		return { error };
	}
	override render() {
		if (!this.state.error) return this.props.children;
		return (
			<div className="gate">
				<h1>{t.start.broke}</h1>
				<p>{this.state.error.message}</p>
				<p>
					<a href="/">{t.start.home}</a>
				</p>
			</div>
		);
	}
}

applyTheme();
const root = document.getElementById('root');
if (root) createRoot(root).render(<Broken><Start /></Broken>);
