import { createHash } from 'node:crypto';

// Shared grammar for the existing flat Node TAP reader. No IO, grants or
// content authority. The Gateway still applies its own source scanner before
// calling this grammar. The portable CLI never returns any source text.
const codePointLength = text => Array.from(text).length;
export function flatTapFailureStanza(lines, i) {
  const match = /^not ok [1-9]\d{0,6} - (.+)$/.exec(lines[i]);
  if (!match || lines[i - 1] !== `# Subtest: ${match[1]}` || lines[i + 1] !== '  ---') return null;
  const limit = Math.min(lines.length, i + 2 + 64);
  let end = i + 2;
  while (end < limit && lines[end] !== '  ...' && /^ {2}/.test(lines[end])) end++;
  if (end === limit || lines[end] !== '  ...' || !lines.slice(i + 2, end).includes("  type: 'test'")) return null;
  const chosen = [];
  let active = false;
  for (let j = i + 2; j < end; j++) {
    const field = /^ {2}(error|expected|actual|code|name|operator|failureType):(?: |$)/.exec(lines[j]);
    if (field) { active = true; chosen.push(j + 1); }
    else if (active && /^ {4}/.test(lines[j])) chosen.push(j + 1);
    else active = false;
    if (chosen.length > 24) return null;
  }
  return { end, chosen };
}
export const validTapDuration = (line, prefix) => {
  if (!line.startsWith(prefix)) return false;
  const number = line.slice(prefix.length);
  return /^(?:0|[1-9]\d{0,8})(?:\.\d{1,9})?$/.test(number) && Number.isFinite(Number(number));
};

export function parseFlatTap(raw, maxStreamLines = 50000) {
  const unavailable = reason => ({ status: 'unavailable', reason });
  if (!raw.endsWith('\n') || /\r(?!\n)/.test(raw)) return unavailable('unsupported-tap');
  const lines = raw.replace(/\r\n/g, '\n').slice(0, -1).split('\n');
  if (lines[0] !== 'TAP version 13' || lines.length < 16 || lines.length > maxStreamLines) return unavailable('unsupported-tap');
  const footer = lines.slice(-9);
  const countText = /^1\.\.([1-9]\d{0,3})$/.exec(footer[0]);
  if (!countText) return unavailable('unsupported-tap');
  const count = Number(countText[1]);
  if (count > 4096) return unavailable('limit-exceeded');
  const failures = [];
  let at = 1, selected = 0;
  for (let n = 1; n <= count; n++) {
    if (at + 5 >= lines.length - 9 || !lines[at].startsWith('# Subtest: ')) return unavailable('unsupported-tap');
    const name = lines[at].slice(11);
    if (!name || codePointLength(name) > 256 || /#\s*(?:skip|todo)\b/i.test(name) ||
      lines[at + 2] !== '  ---' || !validTapDuration(lines[at + 3], '  duration_ms: ') || lines[at + 4] !== "  type: 'test'") return unavailable('unsupported-tap');
    if (lines[at + 1] === `ok ${n} - ${name}` && lines[at + 5] === '  ...') { at += 6; continue; }
    if (lines[at + 1] !== `not ok ${n} - ${name}`) return unavailable('unsupported-tap');
    const stanza = flatTapFailureStanza(lines, at + 1);
    if (!stanza || stanza.end >= lines.length - 9) return unavailable('unsupported-tap');
    const keys = new Set();
    for (let j = at + 3; j < stanza.end; j++) {
      const field = /^ {2}(duration_ms|type|location|failureType|error|code|name|expected|actual|operator|stack):(?: |$)/.exec(lines[j]);
      if (field) { if (keys.has(field[1])) return unavailable('unsupported-tap'); keys.add(field[1]); }
      else if (!keys.size || !/^ {4}/.test(lines[j])) return unavailable('unsupported-tap');
    }
    if (!keys.has('error') || !keys.has('failureType')) return unavailable('unsupported-tap');
    const diagnostic = stanza.chosen.map(line => [line, lines[line - 1]]);
    const errorIndex = diagnostic.findIndex(([, text]) => /^ {2}error: .+/.test(text));
    if (errorIndex < 0) return unavailable('unsupported-tap');
    const [errorLine, errorText] = diagnostic[errorIndex];
    if (/^ {2}error: [|>][-+]?$/u.test(errorText) &&
        (!diagnostic[errorIndex + 1] || diagnostic[errorIndex + 1][0] !== errorLine + 1 ||
          !/^ {4}\S/.test(diagnostic[errorIndex + 1][1]))) return unavailable('unsupported-tap');
    if (diagnostic.some(([, text]) => codePointLength(text) > 256)) return unavailable('limit-exceeded');
    selected += diagnostic.length;
    if (selected > 128 || failures.length >= 32) return unavailable('limit-exceeded');
    failures.push({ line: at + 2, name, diagnostic });
    at = stanza.end + 1;
  }
  if (at !== lines.length - 9 || footer[1] !== `# tests ${count}` || footer[2] !== '# suites 0' ||
      footer[3] !== `# pass ${count - failures.length}` || footer[4] !== `# fail ${failures.length}` ||
      footer[5] !== '# cancelled 0' || footer[6] !== '# skipped 0' || footer[7] !== '# todo 0' ||
      !validTapDuration(footer[8], '# duration_ms ')) return unavailable('unsupported-tap');
  return {status:failures.length?'reported-fail':'reported-pass',
    summary:{total:count,passed:count-failures.length,failed:failures.length},failures};
}

const maxInputBytes = 256 * 1024;
const invalid = () => new Error('Invalid TAP report');
export async function readTapStdin(){
  if(process.stdin.isTTY)throw invalid();
  const chunks=[];let total=0;
  for await(const chunk of process.stdin){
    total+=chunk.length;
    if(total>maxInputBytes)throw invalid();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,total);
}

export function projectTap(input){
  if(!Buffer.isBuffer(input)||input.length>maxInputBytes)throw invalid();
  const base={mode:'portable-tap-metadata',trust:'caller-supplied-unverified',
    processExitCode:null,taskAcceptance:null,actualTokens:null,actualCost:null,
    sourceTextIncluded:false,contentSafetyVerified:false,executionAuthorized:false,networkUsed:false,modelCalls:0};
  const unavailable=reason=>({...base,status:'unavailable',reason,summary:null,failures:[]});
  let raw;
  try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}
  catch{return unavailable('unsafe-content');}
  const parsed=parseFlatTap(raw);
  if(parsed.status==='unavailable')return unavailable(parsed.reason);
  // Only indexes from the strictly recognized stanza are emitted, never text.
  // The source SHA binds the selected line numbers to the caller's exact bytes.
  const failures=parsed.failures.map(f=>{
    const diagnosticRanges=[];
    for(const [line] of f.diagnostic){
      const last=diagnosticRanges.at(-1);
      if(last&&last.endLine+1===line)last.endLine=line;
      else diagnosticRanges.push({startLine:line,endLine:line});
    }
    return {line:f.line,diagnosticRanges};
  });
  return {...base,status:parsed.status,summary:parsed.summary,failures,
    sourceBytes:input.length,sourceDigest:createHash('sha256').update(input).digest('hex')};
}
export function renderTap(r){
  if(r.status==='unavailable')return 'TAP no disponible: '+r.reason+'. Resultado desconocido.';
  return ['TAP declarado: '+r.summary.total+' pruebas, '+r.summary.passed+' correctas, '+r.summary.failed+' fallidas.',
    ...r.failures.map(f=>'Fallo en línea '+f.line+'; diagnóstico: '+f.diagnosticRanges.map(x=>x.startLine===x.endLine?String(x.startLine):x.startLine+'–'+x.endLine).join(', ')),
    'Sin texto original. Código de salida, seguridad del contenido y aceptación no verificados.'].join('\n');
}
