// The whole of a worker that does proof of work, for a bundler to make a file of: a page
// that allows no `blob:` needs one. `proofWorker` says where it is.
import { miner, serve } from './pow.ts';

serve(miner, globalThis as unknown as Parameters<typeof serve>[1]);
