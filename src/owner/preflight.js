'use strict';
const C = require('./config');
const { planDispatch } = require('./dispatch');

// A static check only. Never reads provider credentials, constructs a provider,
// dials, reserves a call, marks a day, or claims that remote readiness was tested.
function outboundPreflight({ tenant, pinSet, publicBaseUrl, mode }) {
  const owners = C.ownerNumbers(tenant);
  const provider = C.settings(tenant).voice === 'openai' ? 'openai' : C.voiceMode(tenant);
  const checks = {
    provider_path_supported: provider !== 'openai',
    owner_briefing_enabled: C.enabled(tenant),
    owner_pin_set: pinSet === true,
    recipient_plan_configured: owners.length > 0,
    callback_plan_valid: owners.length > 0 && owners.every(to => planDispatch({
      tenant, to, kind:'test', publicBaseUrl, mode,
    }).ok),
  };
  return {
    provider,
    status: Object.values(checks).every(Boolean) ? 'local_checks_passed' : 'local_checks_blocked',
    checks,
    provider_connectivity: 'not_checked',
    live_audio: 'not_checked',
    call_placed: false,
  };
}
module.exports = {outboundPreflight};
