import assert from 'node:assert/strict';
import test from 'node:test';
import {safeState,safeSignals} from './compose-smoke-diagnostic.mjs';
test('only the state, bounded exit and health enums can be printed',()=>{
  assert.deepEqual(safeState('exited|1|none'),{state:'exited',exit:1,health:'none'});
  assert.deepEqual(safeState('postgresql://private|999|private-name'),{state:'unknown',exit:null,health:'unknown'});
});
test('only fixed classification strings, never payload or unrecognized errors',()=>{
  assert.deepEqual(safeSignals('private document text'),[]);
  assert.deepEqual(safeSignals('psql:/private/path ERROR: permission denied for user secret'),['FILE_DENIED','SQL_FAILURE']);
});
