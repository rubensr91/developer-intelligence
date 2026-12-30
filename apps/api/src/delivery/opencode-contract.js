'use strict';

const openCodeVersionPattern=/^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})(?:[-+][0-9A-Za-z.-]{1,32})?$/;
const isOpenCodeVersion=value=>typeof value==='string'&&openCodeVersionPattern.test(value);
// Contract probe for /api/info: required version must be well formed; optional pid
// must be a real process id and match the verified owner when one is expected.
function openCodeInfoContract(value,{version,pid,requirePid=false}={}){
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  if(!isOpenCodeVersion(value.version))return false;
  if(version!==undefined&&value.version!==version)return false;
  if(value.pid!==undefined&&(!Number.isSafeInteger(value.pid)||value.pid<=1))return false;
  if(pid!==undefined&&(value.pid===undefined?requirePid:value.pid!==pid))return false;
  return true;
}

module.exports={openCodeVersionPattern,isOpenCodeVersion,openCodeInfoContract};
