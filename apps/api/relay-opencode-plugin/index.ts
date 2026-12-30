import { registerRelayNotice, type NoticeContext } from '../src/delivery/relay-notice';

// V2 documented id/setup entrypoint. This directory is not .opencode/plugins:
// the operator must explicitly select it in a per-location config.
export default {
  id:'di-agent-relay-notice',
  async setup(ctx:NoticeContext){
    return registerRelayNotice(ctx,(state,versions)=>console.log(JSON.stringify({plugin:'di-agent-relay-notice',state,...versions,deliveryVerified:false,executionAuthorized:false})));
  },
};
