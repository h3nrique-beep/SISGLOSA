const { all, one, run, transaction, insertIgnore } = require('./db');
const { httpError } = require('./http');
const { ownedKey } = require('./options');

// Faturamento por OCS (perfil Faturamento): um cabeçalho e uma linha por paciente. owner: id do usuário logado.
const MAX_ITEMS = 500;
const text = (value, label, max = 255) => { value = String(value ?? '').trim(); if (value.length > max) throw httpError(400, `${label}: até ${max} caracteres.`); return value; };
const audited = (row) => row.billed - row.glosa + row.ajuste;
const numbers = (row) => ({ ...row, billed: Number(row.billed || 0), glosa: Number(row.glosa || 0), ajuste: Number(row.ajuste || 0) });
const withAudited = (row) => { row = numbers(row); return { ...row, auditado: audited(row) }; };

async function list(owner) {
  return (await all('SELECT r.id, r.period, r.ocs, COUNT(i.id) AS patients, SUM(i.billed) AS billed, SUM(i.glosa) AS glosa, SUM(i.ajuste) AS ajuste FROM billing_reports r LEFT JOIN billing_items i ON i.report_id=r.id WHERE r.owner_id=? AND r.deleted_at IS NULL GROUP BY r.id, r.period, r.ocs ORDER BY r.id DESC', [owner])).map((row) => ({ ...withAudited(row), patients: Number(row.patients) }));
}
async function get(id, owner, connection) {
  const report = await one('SELECT id, period, ocs, billed_group, sent_creditor, sent_provider FROM billing_reports WHERE id=? AND owner_id=? AND deleted_at IS NULL', [id, owner], connection);
  if (!report) throw httpError(404, 'Faturamento não encontrado.');
  report.items = (await all('SELECT patient, guide_code, billed, glosa, ajuste, justification FROM billing_items WHERE report_id=? ORDER BY id', [id], connection)).map(withAudited);
  return report;
}
// Prévia: o que está digitado, no formato do relatório, sem validar nem gravar.
const preview = (data) => ({ ...data, period: String(data.period ?? ''), items: (Array.isArray(data.items) ? data.items : []).map(withAudited) });
async function save(owner, data) {
  const id = Number(data.id || 0);
  if (!Number.isSafeInteger(id) || id < 0) throw httpError(400, 'Faturamento inválido.');
  const header = [text(data.period, 'Mês/ano', 50), text(data.ocs, 'OCS'), text(data.billed_group, 'Grupo faturado'), text(data.sent_creditor, 'Envio ao credenciante', 50), text(data.sent_provider, 'Envio ao credenciado', 50)];
  if (!header[0] || !header[1]) throw httpError(400, 'Informe o mês/ano do faturamento e a OCS.');
  const items = (Array.isArray(data.items) ? data.items : []).map((item, index) => {
    const line = `Linha ${index + 1}`;
    const row = { patient: text(item.patient, `${line}, nome`), guide_code: text(item.guide_code, `${line}, nº da guia`, 50), justification: text(item.justification, `${line}, justificativa`, 5000), ...numbers({ billed: item.billed, glosa: item.glosa, ajuste: item.ajuste }) };
    if ([row.billed, row.glosa, row.ajuste].some((value) => !Number.isFinite(value) || value < 0)) throw httpError(400, `${line}: valor inválido.`);
    if (!row.patient) throw httpError(400, `${line}: informe o nome.`);
    return row;
  });
  if (!items.length) throw httpError(400, 'Inclua pelo menos um paciente.');
  if (items.length > MAX_ITEMS) throw httpError(400, `O faturamento aceita até ${MAX_ITEMS} pacientes.`);
  return transaction(async (connection) => {
    let reportId = id;
    if (id) { await get(id, owner, connection); await run('UPDATE billing_reports SET period=?, ocs=?, billed_group=?, sent_creditor=?, sent_provider=? WHERE id=?', [...header, id], connection); }
    else reportId = Number((await run('INSERT INTO billing_reports (period, ocs, billed_group, sent_creditor, sent_provider, owner_id) VALUES (?, ?, ?, ?, ?, ?)', [...header, owner], connection)).lastInsertRowid);
    await run('DELETE FROM billing_items WHERE report_id=?', [reportId], connection);
    for (const item of items) await run('INSERT INTO billing_items (report_id, patient, guide_code, billed, glosa, ajuste, justification) VALUES (?, ?, ?, ?, ?, ?, ?)', [reportId, item.patient, item.guide_code, item.billed.toFixed(2), item.glosa.toFixed(2), item.ajuste.toFixed(2), item.justification], connection);
    return get(reportId, owner, connection);
  });
}
// Exclusão lógica, como nas guias: sai da lista e continua no banco.
async function remove(id, owner) {
  if (!(await run('UPDATE billing_reports SET deleted_at=CURRENT_TIMESTAMP WHERE id=? AND owner_id=? AND deleted_at IS NULL', [id, owner])).changes) throw httpError(404, 'Faturamento não encontrado.');
}

// Justificativas que o usuário escolheu salvar; dividem a tabela com as das guias, separadas por este "módulo".
const MODULE = 'Faturamento';
const validJustification = (value) => { value = text(value, 'Justificativa', 5000); if (!value) throw httpError(400, 'Justificativa inválida.'); return value; };
const justifications = async (owner) => (await all('SELECT justification FROM saved_justifications WHERE owner_id=? AND module=? ORDER BY justification', [owner, MODULE])).map((row) => row.justification);
async function saveJustification(owner, value) {
  value = validJustification(value);
  await insertIgnore('INSERT INTO saved_justifications (fingerprint, justification, owner_id, module) VALUES (?, ?, ?, ?)', [ownedKey(owner, MODULE, value), value, owner, MODULE]);
  return { justification: value };
}
const deleteJustification = async (owner, value) => { await run('DELETE FROM saved_justifications WHERE fingerprint=?', [ownedKey(owner, MODULE, validJustification(value))]); };

module.exports = { list, get, preview, save, remove, justifications, saveJustification, deleteJustification };
