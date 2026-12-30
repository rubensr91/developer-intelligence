'use strict';

// Shared by read-only Delivery verification and the CI profile classifier.
// Exact ASCII names; case variants and malformed children remain reserved,
// never silently fall back to the legacy declaration.
const legacyScopePath = '.github/di-change-scope.json';
const scopeDirectory = '.github/di-scopes';
const independent = /^\.github\/di-scopes\/(TASK-DI-[1-9][0-9]{0,8})\/(DEL-[A-Z0-9][A-Z0-9_-]{0,62})\.json$/;

function independentScopeTask(path) {
  if(typeof path!=='string')return null;
  const match=independent.exec(path);
  return match?.[0]===path ? match[1] : null;
}
function isScopeNamespace(path) {
  if(typeof path !== 'string') return false;
  const lower=path.toLowerCase();
  return lower===legacyScopePath||lower.startsWith(legacyScopePath+'/')||
    lower===scopeDirectory||lower.startsWith(scopeDirectory+'/');
}
function isScopePath(path) {
  return path===legacyScopePath||independentScopeTask(path)!==null;
}
function validScopeChange(path,status) {
  return path===legacyScopePath ? status==='A'||status==='M' :
    independentScopeTask(path)!==null&&status==='A';
}
module.exports={legacyScopePath,scopeDirectory,independentScopeTask,isScopeNamespace,isScopePath,validScopeChange};
