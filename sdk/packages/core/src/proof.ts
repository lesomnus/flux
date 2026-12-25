import { FluxError } from './errors.ts';

/** What a board asks of an anonymous visitor before they write, once a session. */
export type Challenge =
	| {
			/** Work for the visitor's device. The SDK does it by itself. */
			readonly kind: 'pow';
			readonly puzzle: string;
			/** Each bit more doubles the work. */
			readonly difficulty: number;
			/** Local time after which the puzzle is good for nothing, in ms. */
			readonly expires: number;
	  }
	| {
			/** The widget of a service, which the site has to show: see `captcha` of `createFlux`. */
			readonly kind: 'captcha';
			/** `turnstile`, `hcaptcha`, or what the board calls another one. */
			readonly provider: string;
			readonly siteKey: string;
	  };

/** What `captcha` of `createFlux` is called with. */
export interface CaptchaParams {
	readonly provider: string;
	readonly siteKey: string;
	/** Fires when nobody waits for the token any more. */
	readonly signal: AbortSignal;
}

/** What `flux.proof` holds. */
export interface ProofSnapshot {
	/** `none` when the visitor may write without, `needed` until a write or `flux.prove()` begins it. */
	readonly status: 'none' | 'needed' | 'working' | 'failed';
	readonly kind: Challenge['kind'] | null;
	/** While it works how far it is, from 0 to 1. It is a guess, since luck has a part in it. 0 for a captcha. */
	readonly progress: number;
	readonly error: FluxError | null;
}

/** @internal */
export type WireChallenge =
	| { kind: 'pow'; puzzle: string; difficulty: number; expires_in: number }
	| { kind: 'captcha'; provider: string; site_key: string };

/** @internal One of a kind that is not known is one that nothing here can meet. */
export function challengeOf(w: WireChallenge | null | undefined): Challenge | null {
	if (!w) return null;
	return w.kind === 'pow'
		? { kind: 'pow', puzzle: w.puzzle, difficulty: w.difficulty, expires: Date.now() + w.expires_in * 1_000 }
		: { kind: 'captcha', provider: w.provider, siteKey: w.site_key };
}
