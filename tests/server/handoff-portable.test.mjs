import test from 'node:test';
import {verifyHandoff} from './fixture-host.mjs';

test('real bridges on an isolated portable copy, switch and rollback keep current memory',
  t=>verifyHandoff(t,'portable'));
