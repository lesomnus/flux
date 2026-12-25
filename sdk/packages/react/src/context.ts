import type { Flux } from '@lesomnus/flux';
import { createContext, createElement, type ReactElement, type ReactNode, useContext } from 'react';

const Context = createContext<Flux | null>(null);

export interface FluxProviderProps {
	/** Made with `createFlux` outside of rendering, once per page. The provider does not close it. */
	flux: Flux;
	children?: ReactNode;
}

/** Gives the hooks below it their client. */
export function FluxProvider({ flux, children }: FluxProviderProps): ReactElement {
	return createElement(Context.Provider, { value: flux }, children);
}

/** The client of the nearest {@link FluxProvider}. */
export function useFlux(): Flux {
	const flux = useContext(Context);
	if (!flux) throw new Error('flux hooks need a <FluxProvider> above them');
	return flux;
}
