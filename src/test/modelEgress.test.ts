import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getConfig,
  modelEgressAllowed,
  resolveCompressionMode,
  telemetryExportAllowed,
} from '../types';
import { setGhcpMemSettings } from './__mocks__/vscode';

test('getConfig keeps OTel export off in enterprise mode until telemetry export is approved', () => {
  const otel = { 'otel.enabled': true, 'otel.endpoint': 'http://127.0.0.1:4318' };
  const restoreLocked = setGhcpMemSettings({ enterpriseMode: true, ...otel });
  try {
    assert.equal(getConfig().otel.enabled, false);
  } finally {
    restoreLocked();
  }
  const restoreApproved = setGhcpMemSettings({
    enterpriseMode: true,
    allowTelemetryExport: true,
    ...otel,
  });
  try {
    assert.equal(getConfig().otel.enabled, true);
  } finally {
    restoreApproved();
  }
  assert.equal(telemetryExportAllowed(false, false), true);
});

test('model egress: enterprise mode keeps compression local unless the approval is set', () => {
  assert.equal(resolveCompressionMode('auto', true, false), 'local');
  assert.equal(resolveCompressionMode('auto', true, true), 'auto');
  assert.equal(resolveCompressionMode('auto', false, false), 'auto');
  assert.equal(resolveCompressionMode('local', false, true), 'local');
});

test('model egress: the approval only changes behaviour inside enterprise mode', () => {
  assert.equal(modelEgressAllowed(true, false), false);
  assert.equal(modelEgressAllowed(true, true), true);
  assert.equal(modelEgressAllowed(false, false), true);
});
