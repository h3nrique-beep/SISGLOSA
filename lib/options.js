const crypto = require('node:crypto');
const { all, run, insertIgnore } = require('./db');
const { httpError } = require('./http');
const { MODULES, DEFAULT_ADJUSTMENT_JUSTIFICATION, validModule } = require('./modules');

// Listas de sugestão da tela da guia: OCS, paciente, especificação, módulos e justificativas.
const fingerprint = (value) => crypto.createHash('sha256').update(String(value).trim()).digest('hex');
const SUGGESTION_KINDS = ['ocs', 'patients', 'specifications'];
// Sugestões removidas pelo usuário (x): continuam nas guias, só deixam de ser sugeridas para ele.
// Cada usuário tem as suas; o fingerprint leva o dono para a chave única não juntar usuários diferentes.
// Registros antigos (owner_id NULL, de antes da 2.3.1) ganham dono na inicialização (adoptLegacy).
const mine = 'owner_id=?';
const ownedKey = (owner, ...parts) => fingerprint([owner, ...parts].join('\n'));
async function visible(owner, kind, values) {
  const hidden = new Set(column(await all(`SELECT suggestion FROM hidden_suggestions WHERE kind=? AND ${mine}`, [kind, owner]), 'suggestion').map((value) => value.trim()));
  return values.filter((value) => !hidden.has(String(value).trim()));
}
const column = (rows, name) => rows.map((row) => row[name]);
// Sugestões tiradas das guias: só das guias do próprio usuário (owner = id do usuário logado).
const ownItems = 'guide_items i JOIN guides g ON g.number = i.guide_number AND g.owner_id = ?';
const ocs = async (owner) => visible(owner, 'ocs', column(await all("SELECT DISTINCT ocs FROM guides WHERE owner_id=? AND trim(ocs)<>'' ORDER BY ocs", [owner]), 'ocs'));
const patients = async (owner) => visible(owner, 'patients', column(await all("SELECT DISTINCT patient FROM guides WHERE owner_id=? AND trim(patient)<>'' ORDER BY patient", [owner]), 'patient'));
const specifications = async (owner, module) => visible(owner, 'specifications', column(await all(`SELECT DISTINCT i.specification FROM ${ownItems} WHERE i.module=? AND trim(i.specification)<>'' ORDER BY i.specification`, [owner, module || '']), 'specification'));
async function modules(owner) {
  return [...MODULES, ...column(await all('SELECT module FROM saved_modules WHERE owner_id=? ORDER BY module', [owner]), 'module')];
}
// Só títulos criados pelo usuário; os módulos padrão são fixos.
const validCustomModule = (value) => { value = String(value || '').trim(); if (!validModule(value) || MODULES.includes(value) || value.length > 255) throw httpError(400, 'Título inválido.'); return value; };
async function saveModule(owner, value) {
  value = validCustomModule(value);
  await insertIgnore('INSERT INTO saved_modules (fingerprint, module, owner_id) VALUES (?, ?, ?)', [ownedKey(owner, 'module', value), value, owner]);
  return { module: value };
}
const deleteModule = async (owner, value) => { await run('DELETE FROM saved_modules WHERE fingerprint=?', [ownedKey(owner, 'module', validCustomModule(value))]); };
// Até a 2.4.7 todo título usado em guia entrava na lista: vira salvo uma única vez, para o que o usuário remover não voltar.
async function adoptModules() {
  if ((await all("SELECT setting_key FROM system_settings WHERE setting_key='saved_modules_adopted'")).length) return;
  for (const row of await all(`SELECT DISTINCT g.owner_id, i.module FROM guide_items i JOIN guides g ON g.number=i.guide_number WHERE g.owner_id IS NOT NULL AND i.module NOT IN (${MODULES.map(() => '?').join(',')})`, MODULES)) if (validModule(row.module)) await saveModule(row.owner_id, row.module);
  await insertIgnore('INSERT INTO system_settings (setting_key, setting_value) VALUES (?, ?)', ['saved_modules_adopted', '1']);
}
async function hideSuggestion(owner, kind, value) {
  value = String(value || '').trim();
  if (!SUGGESTION_KINDS.includes(kind) || !value || value.length > 5000) throw httpError(400, 'Sugestão inválida.');
  await insertIgnore('INSERT INTO hidden_suggestions (fingerprint, kind, suggestion, owner_id) VALUES (?, ?, ?, ?)', [ownedKey(owner, kind, value), kind, value, owner]);
}

// Especialidades: lista só do que o usuário salvou; remover não altera guias já gravadas.
const validSpecialty = (value) => { value = String(value || '').trim(); if (!value || value.length > 255) throw httpError(400, 'Especialidade inválida.'); return value; };
const specialties = async (owner) => column(await all('SELECT specialty FROM saved_specialties WHERE owner_id=? ORDER BY specialty', [owner]), 'specialty');
async function saveSpecialty(owner, value) {
  value = validSpecialty(value);
  await insertIgnore('INSERT INTO saved_specialties (fingerprint, specialty, owner_id) VALUES (?, ?, ?)', [ownedKey(owner, 'specialty', value), value, owner]);
  return { specialty: value };
}
const deleteSpecialty = async (owner, value) => { await run('DELETE FROM saved_specialties WHERE specialty=? AND owner_id=?', [validSpecialty(value), owner]); };

// A lista de justificativas varre todos os itens e bloqueava o servidor por centenas de ms: fica em memória até uma gravação a invalidar.
let version = 0;
const cache = new Map();
const invalidate = () => { version += 1; };
// Cada módulo tem a sua lista: as justificativas usadas nos itens daquele módulo e as salvas nele.
// Registros salvos antes da separação (module '') aparecem em todos os módulos do dono até serem excluídos.
const inModule = "(module=? OR module='')";
async function justifications(owner, module) {
  module = String(module || '');
  const key = `${owner}\n${module}`, current = version; const hit = cache.get(key); if (hit?.version === current) return hit.value;
  const deleted = new Set(column(await all(`SELECT justification FROM deleted_justifications WHERE ${mine} AND ${inModule}`, [owner, module]), 'justification').map((value) => value.trim()));
  const fromGuides = column(await all(`SELECT DISTINCT i.justification FROM ${ownItems} WHERE i.module=? AND trim(i.justification)<>'' AND i.justification NOT LIKE 'Ajuste, será pago%' ORDER BY i.justification`, [owner, module]), 'justification').map((value) => value.trim());
  const manuallySaved = column(await all(`SELECT justification FROM saved_justifications WHERE ${mine} AND ${inModule} ORDER BY justification`, [owner, module]), 'justification').map((value) => value.trim());
  const saved = [...new Set([...manuallySaved, ...fromGuides])].filter((value) => !deleted.has(value));
  const value = [...new Set([...(module.startsWith('Ajuste') ? [DEFAULT_ADJUSTMENT_JUSTIFICATION] : []), ...saved])];
  if (current === version) cache.set(key, { version: current, value });
  return value;
}
const validJustification = (value) => { value = String(value || '').trim(); if (!value || value.length > 5000) throw httpError(400, 'Justificativa inválida.'); return value; };
const validJustificationModule = (module) => { module = String(module || '').trim(); if (!validModule(module)) throw httpError(400, 'Módulo inválido.'); return module; };
async function saveJustification(owner, module, value) {
  value = validJustification(value); module = validJustificationModule(module);
  await run(`DELETE FROM deleted_justifications WHERE justification=? AND ${mine} AND ${inModule}`, [value, owner, module]);
  await insertIgnore('INSERT INTO saved_justifications (fingerprint, justification, owner_id, module) VALUES (?, ?, ?, ?)', [ownedKey(owner, module, value), value, owner, module]);
  invalidate();
  return { justification: value, module };
}
async function deleteJustification(owner, module, value) {
  value = validJustification(value); module = validJustificationModule(module);
  if (value === DEFAULT_ADJUSTMENT_JUSTIFICATION) throw httpError(400, 'A justificativa padrão de ajuste não pode ser excluída.');
  await run('DELETE FROM saved_justifications WHERE justification=? AND owner_id=? AND module=?', [value, owner, module]);
  await insertIgnore('INSERT INTO deleted_justifications (fingerprint, justification, owner_id, module) VALUES (?, ?, ?, ?)', [ownedKey(owner, module, value), value, owner, module]);
  invalidate();
}

// Até a 2.3.0 essas listas eram uma só para todos e não guardavam quem criou. Na inicialização, cada registro sem dono
// vira cópia de quem pode tê-lo criado: justificativa salva, dos usuários de guias que não são administradores
// (ou de todos os de guias, se não houver nenhum assim); excluídas e sugestões ocultas, que só escondem, de todos os de guias.
async function adoptLegacy() {
  await adoptModules();
  const users = await all('SELECT id, role, roles FROM users');
  const has = (user, role) => String(user.roles || user.role).split(',').includes(role);
  const writers = users.filter((user) => has(user, 'user')), auditors = writers.filter((user) => !has(user, 'admin'));
  for (const [table, owners] of [['saved_justifications', auditors.length ? auditors : writers], ['deleted_justifications', writers], ['hidden_suggestions', writers]]) {
    if (!owners.length) continue;
    for (const row of await all(`SELECT * FROM ${table} WHERE owner_id IS NULL`)) {
      for (const { id } of owners) {
        if (table === 'hidden_suggestions') await insertIgnore('INSERT INTO hidden_suggestions (fingerprint, kind, suggestion, owner_id) VALUES (?, ?, ?, ?)', [ownedKey(id, row.kind, row.suggestion), row.kind, row.suggestion, id]);
        else await insertIgnore(`INSERT INTO ${table} (fingerprint, justification, owner_id) VALUES (?, ?, ?)`, [ownedKey(id, row.justification), row.justification, id]);
      }
      await run(`DELETE FROM ${table} WHERE fingerprint=? AND owner_id IS NULL`, [row.fingerprint]);
    }
  }
  invalidate();
}

module.exports = { ownedKey, adoptLegacy, ocs, patients, specifications, specialties, saveSpecialty, deleteSpecialty, modules, saveModule, deleteModule, hideSuggestion, justifications, saveJustification, deleteJustification, invalidate };
