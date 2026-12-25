// What `realm.ts` runs in place of an app. It is compiled by Metro, with the packages as
// they are built, and hands them out.
import * as lib from '@lesomnus/flux-react-native';

Object.assign(globalThis, { lib });
