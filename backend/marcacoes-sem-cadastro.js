'use strict';

/**
 * Marcações de ponto cuja matrícula não existe no cadastro local
 * (`qrcod_2023`).
 *
 * O caso típico é o de um funcionário que bate ponto com uma matrícula
 * provisória no REP (ou que teve a matrícula alterada na Exata) e cujos pontos
 * chegam à `marcacoes_ponto` com uma matrícula que o sistema não consegue
 * relacionar a nenhum colaborador. Esses pontos não aparecem no painel nem nos
 * relatórios.
 *
 * O módulo apenas lê, exceto pela reatribuição explícita de uma matrícula
 * órfã para outra já cadastrada (com registro em `audit_log`).
 */

const { parseDate, parsePeriodo } = require('./marcacoes-locais');

const DIAS_PADRAO = 30;
const POR_PAGINA_PADRAO = 20;
const MAX_POR_PAGINA = 200;
const MAX_GRUPOS_CSV = 5000;
const MAX_PONTOS = 5000;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function formatYMD(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function hoje() {
  const agora = new Date();
  return new Date(agora.getFullYear(), agora.getMonth(), agora.getDate());
}

/**
 * Resolve o período do filtro. Sem datas informadas usa os últimos 30 dias,
 * para não varrer a tabela inteira em uma consulta acidental.
 */
function periodoResolvido(dataInicio, dataFim) {
  let inicio = parseDate(dataInicio);
  let fim = parseDate(dataFim);

  if (!inicio && !fim) {
    fim = hoje();
    inicio = new Date(fim.getFullYear(), fim.getMonth(), fim.getDate() - DIAS_PADRAO);
  } else if (!inicio) {
    inicio = new Date(fim.getFullYear(), fim.getMonth(), fim.getDate() - DIAS_PADRAO);
  } else if (!fim) {
    fim = hoje();
  }

  const periodo = parsePeriodo(formatYMD(inicio), formatYMD(fim));
  return { ...periodo, dataInicio: formatYMD(inicio), dataFim: formatYMD(fim) };
}

function inteiroPositivo(value, fallback, maximo) {
  const numero = Math.trunc(Number(value));
  if (!Number.isFinite(numero) || numero <= 0) return fallback;
  return Math.min(numero, maximo);
}

function normalizarFiltros(filtros = {}) {
  const periodo = periodoResolvido(filtros.dataInicio, filtros.dataFim);
  const busca = String(filtros.busca ?? '').trim();
  const provedor = String(filtros.provedor ?? '').trim().toLowerCase();
  const empresasistemaNumero = Number(filtros.empresasistema);
  const empresasistema = Number.isFinite(empresasistemaNumero) && empresasistemaNumero > 0
    ? Math.trunc(empresasistemaNumero)
    : null;

  return {
    periodo,
    busca,
    provedor,
    empresasistema,
    pagina: inteiroPositivo(filtros.pagina, 1, 1000000),
    porPagina: inteiroPositivo(filtros.porPagina, POR_PAGINA_PADRAO, MAX_POR_PAGINA),
    semPaginacao: Boolean(filtros.semPaginacao),
  };
}

/** Monta o WHERE compartilhado pelas consultas do módulo. */
function montarWhere(filtros) {
  const where = ['q.id IS NULL', 'm.data_marcacao >= ?', 'm.data_marcacao < ?'];
  const params = [filtros.periodo.inicio, filtros.periodo.fimExclusivo];

  if (filtros.provedor) {
    where.push('m.provedor = ?');
    params.push(filtros.provedor);
  }
  if (filtros.empresasistema !== null) {
    where.push('m.empresasistema = ?');
    params.push(filtros.empresasistema);
  }
  if (filtros.busca) {
    const termo = `%${filtros.busca}%`;
    where.push('(m.matricula LIKE ? OR m.cpf LIKE ? OR m.pis LIKE ?)');
    params.push(termo, termo, termo);
  }

  return { where: where.join(' AND '), params };
}

const FROM_ORFAOS = `
  FROM marcacoes_ponto m
  LEFT JOIN qrcod_2023 q ON q.matricula = m.matricula`;

function quebrarLista(valor) {
  return String(valor ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const texto = String(value).replace(/\r?\n/g, ' ');
  return /[";\n]/.test(texto) ? `"${texto.replace(/"/g, '""')}"` : texto;
}

/** Nomes/cpf/pis já conhecidos na espelho de funcionários da Exata. */
async function carregarFuncionariosExata(pool, matriculas) {
  const mapa = new Map();
  const unicas = [...new Set(matriculas.map((matricula) => String(matricula ?? '').trim()).filter(Boolean))];
  if (unicas.length === 0) return mapa;

  const [rows] = await pool.query(
    `SELECT matricula, nome, cpf, pis
       FROM funcionario_exata
      WHERE matricula IN (?)`,
    [unicas]
  );
  for (const row of rows) {
    mapa.set(String(row.matricula).trim(), row);
  }
  return mapa;
}

/**
 * Procura na Exata uma matrícula atual para o mesmo CPF/PIS e confirma se ela
 * existe no cadastro local. É o que permite sugerir a correção de uma
 * matrícula provisória (ex.: 1519 -> 14000139).
 */
async function carregarSugestoes(pool, grupos) {
  const sugestoes = new Map();
  const cpf = [...new Set(grupos.map((item) => String(item.cpf ?? '').trim()).filter(Boolean))];
  const pis = [...new Set(grupos.map((item) => String(item.pis ?? '').trim()).filter(Boolean))];
  if (cpf.length === 0 && pis.length === 0) return sugestoes;

  const condicoes = [];
  const params = [];
  if (cpf.length > 0) {
    condicoes.push('cpf IN (?)');
    params.push(cpf);
  }
  if (pis.length > 0) {
    condicoes.push('pis IN (?)');
    params.push(pis);
  }

  const [candidatos] = await pool.query(
    `SELECT matricula, nome, cpf, pis
       FROM funcionario_exata
      WHERE ${condicoes.join(' OR ')}`,
    params
  );
  if (candidatos.length === 0) return sugestoes;

  const matriculasCandidatas = [...new Set(candidatos.map((row) => String(row.matricula).trim()))];
  const [locais] = await pool.query(
    `SELECT matricula, nome, ativo, empresa
       FROM qrcod_2023
      WHERE matricula IN (?)`,
    [matriculasCandidatas]
  );
  const localPorMatricula = new Map(
    locais.map((row) => [String(row.matricula).trim(), row])
  );

  for (const grupo of grupos) {
    const cpfGrupo = String(grupo.cpf ?? '').trim();
    const pisGrupo = String(grupo.pis ?? '').trim();
    const matriculaGrupo = String(grupo.matricula ?? '').trim();

    for (const candidato of candidatos) {
      const matricula = String(candidato.matricula).trim();
      if (matricula === matriculaGrupo) continue;
      const mesmoCpf = cpfGrupo && String(candidato.cpf ?? '').trim() === cpfGrupo;
      const mesmoPis = pisGrupo && String(candidato.pis ?? '').trim() === pisGrupo;
      if (!mesmoCpf && !mesmoPis) continue;

      const local = localPorMatricula.get(matricula);
      if (!local) continue;

      sugestoes.set(matriculaGrupo, {
        matricula,
        nome: local.nome ?? candidato.nome ?? null,
        ativo: Number(local.ativo) ? 1 : 0,
        empresa: local.empresa ?? null,
        motivo: mesmoCpf && mesmoPis ? 'CPF e PIS' : (mesmoCpf ? 'CPF' : 'PIS'),
      });
      break;
    }
  }

  return sugestoes;
}

/**
 * Lista as matrículas com marcações e sem cadastro em `qrcod_2023`, com
 * resumo, sugestões de correção e paginação.
 */
async function listarMarcacoesSemCadastro(pool, filtros = {}) {
  const normalizados = normalizarFiltros(filtros);
  const { where, params } = montarWhere(normalizados);

  const [resumoRows] = await pool.query(
    `SELECT COUNT(*) AS total_marcacoes,
            COUNT(DISTINCT m.matricula) AS total_matriculas,
            MIN(m.data_marcacao) AS primeiro_ponto,
            MAX(m.data_marcacao) AS ultimo_ponto
       ${FROM_ORFAOS}
      WHERE ${where}`,
    params
  );

  const [porProvedorRows] = await pool.query(
    `SELECT m.provedor, COUNT(*) AS total
       ${FROM_ORFAOS}
      WHERE ${where}
      GROUP BY m.provedor
      ORDER BY total DESC`,
    params
  );

  const [totalRows] = await pool.query(
    `SELECT COUNT(*) AS total
       FROM (
         SELECT m.matricula
           ${FROM_ORFAOS}
          WHERE ${where}
          GROUP BY m.matricula
       ) AS grupos`,
    params
  );
  const totalGrupos = Number(totalRows[0]?.total) || 0;

  let limite;
  let offset;
  if (normalizados.semPaginacao) {
    limite = Math.min(Math.max(totalGrupos, 1), MAX_GRUPOS_CSV);
    offset = 0;
  } else {
    limite = normalizados.porPagina;
    offset = (normalizados.pagina - 1) * normalizados.porPagina;
  }

  const [grupos] = await pool.query(
    `SELECT m.matricula,
            COUNT(*) AS total,
            MIN(m.data_marcacao) AS primeiro_ponto,
            MAX(m.data_marcacao) AS ultimo_ponto,
            COUNT(DISTINCT m.empresasistema) AS total_empresas,
            COUNT(DISTINCT m.reppid) AS total_reps,
            GROUP_CONCAT(DISTINCT m.provedor ORDER BY m.provedor SEPARATOR ',') AS provedores,
            GROUP_CONCAT(DISTINCT m.empresasistema ORDER BY m.empresasistema SEPARATOR ',') AS empresasistemas,
            MAX(m.cpf) AS cpf,
            MAX(m.pis) AS pis
       ${FROM_ORFAOS}
      WHERE ${where}
      GROUP BY m.matricula
      ORDER BY total DESC, m.matricula ASC
      LIMIT ? OFFSET ?`,
    [...params, limite, offset]
  );

  const matriculas = grupos.map((grupo) => grupo.matricula);
  const [funcionariosExata, sugestoes] = await Promise.all([
    carregarFuncionariosExata(pool, matriculas),
    carregarSugestoes(pool, grupos),
  ]);

  const itens = grupos.map((grupo) => {
    const matricula = String(grupo.matricula ?? '').trim();
    const exata = funcionariosExata.get(matricula) || null;
    return {
      matricula,
      nome_exata: exata?.nome ?? null,
      cpf: grupo.cpf ?? exata?.cpf ?? null,
      pis: grupo.pis ?? exata?.pis ?? null,
      total: Number(grupo.total) || 0,
      primeiro_ponto: grupo.primeiro_ponto ?? null,
      ultimo_ponto: grupo.ultimo_ponto ?? null,
      total_empresas: Number(grupo.total_empresas) || 0,
      total_reps: Number(grupo.total_reps) || 0,
      provedores: quebrarLista(grupo.provedores),
      empresasistemas: quebrarLista(grupo.empresasistemas).map(Number),
      sugestao: sugestoes.get(matricula) || null,
    };
  });

  const resumo = resumoRows[0] || {};
  const totalPaginas = normalizados.semPaginacao
    ? (totalGrupos > 0 ? 1 : 0)
    : Math.ceil(totalGrupos / normalizados.porPagina);

  return {
    periodo: {
      dataInicio: normalizados.periodo.dataInicio,
      dataFim: normalizados.periodo.dataFim,
    },
    resumo: {
      total_matriculas: Number(resumo.total_matriculas) || 0,
      total_marcacoes: Number(resumo.total_marcacoes) || 0,
      primeiro_ponto: resumo.primeiro_ponto ?? null,
      ultimo_ponto: resumo.ultimo_ponto ?? null,
      por_provedor: porProvedorRows.reduce((acc, row) => {
        acc[row.provedor || 'desconhecido'] = Number(row.total) || 0;
        return acc;
      }, {}),
    },
    itens,
    paginacao: {
      pagina: normalizados.pagina,
      porPagina: normalizados.semPaginacao ? Math.max(itens.length, 1) : normalizados.porPagina,
      total: totalGrupos,
      totalPaginas,
    },
  };
}

/** Detalha as marcações individuais de uma matrícula órfã. */
async function listarPontosMatriculaSemCadastro(pool, matricula, filtros = {}) {
  const alvo = String(matricula ?? '').trim();
  if (!alvo) throw new Error('Informe a matrícula');

  const normalizados = normalizarFiltros(filtros);
  const { where, params } = montarWhere(normalizados);

  const [rows] = await pool.query(
    `SELECT m.id, m.matricula, m.empresasistema, m.reppid, m.nsr, m.data_marcacao,
            m.data_hora_coleta, m.cpf, m.pis, m.provedor, m.num_serie_relogio,
            m.status_exportacao
       ${FROM_ORFAOS}
      WHERE ${where} AND m.matricula = ?
      ORDER BY m.data_marcacao ASC, m.id ASC
      LIMIT ${MAX_PONTOS}`,
    [...params, alvo]
  );

  return {
    matricula: alvo,
    periodo: {
      dataInicio: normalizados.periodo.dataInicio,
      dataFim: normalizados.periodo.dataFim,
    },
    total: rows.length,
    pontos: rows.map((row) => ({
      id: row.id,
      matricula: row.matricula,
      empresasistema: row.empresasistema,
      reppid: row.reppid,
      nsr: row.nsr,
      data_marcacao: row.data_marcacao,
      data_hora_coleta: row.data_hora_coleta,
      cpf: row.cpf,
      pis: row.pis,
      provedor: row.provedor,
      num_serie_relogio: row.num_serie_relogio,
      status_exportacao: row.status_exportacao,
    })),
  };
}

/** Gera o CSV da lista (separador `;`, pronto para Excel). */
function gerarCsvMarcacoesSemCadastro(resultado) {
  const linhas = [[
    'Matrícula',
    'Nome na Exata',
    'CPF',
    'PIS',
    'Marcações',
    'Primeiro ponto',
    'Último ponto',
    'Provedores',
    'Empresas (empresasistema)',
    'REPs',
    'Sugestão de matrícula',
    'Nome sugerido',
    'Ativo sugerido',
    'Empresa sugerida',
  ]];

  for (const item of resultado?.itens || []) {
    linhas.push([
      item.matricula,
      item.nome_exata || '',
      item.cpf || '',
      item.pis || '',
      item.total ?? 0,
      item.primeiro_ponto || '',
      item.ultimo_ponto || '',
      (item.provedores || []).join(', '),
      (item.empresasistemas || []).join(', '),
      item.total_reps ?? 0,
      item.sugestao?.matricula || '',
      item.sugestao?.nome || '',
      item.sugestao ? (item.sugestao.ativo ? 'Sim' : 'Não') : '',
      item.sugestao?.empresa || '',
    ]);
  }

  const resumo = resultado?.resumo;
  if (resumo) {
    linhas.push([]);
    linhas.push(['Resumo', '']);
    linhas.push(['Matrículas sem cadastro', resumo.total_matriculas ?? 0]);
    linhas.push(['Marcações', resumo.total_marcacoes ?? 0]);
    linhas.push(['Período', `${resultado.periodo?.dataInicio || ''} a ${resultado.periodo?.dataFim || ''}`]);
    for (const [provedor, total] of Object.entries(resumo.por_provedor || {})) {
      linhas.push([`Provedor: ${provedor}`, total]);
    }
  }

  return linhas.map((linha) => linha.map(csvCell).join(';')).join('\r\n');
}

/**
 * Reatribui todas as marcações de uma matrícula sem cadastro para outra
 * matrícula já existente em `qrcod_2023`. Usado para corrigir casos como o de
 * uma matrícula provisória do REP que depois foi trocada no cadastro.
 */
async function reatribuirMarcacoesSemCadastro(pool, {
  matriculaOrigem,
  matriculaDestino,
  empresasistema,
  provedor,
  dataInicio,
  dataFim,
  usuario = null,
} = {}) {
  const origem = String(matriculaOrigem ?? '').trim();
  const destino = String(matriculaDestino ?? '').trim();
  if (!origem) throw new Error('Informe a matrícula de origem');
  if (!destino) throw new Error('Informe a matrícula de destino');
  if (origem === destino) throw new Error('A matrícula de destino deve ser diferente da origem');

  const [destinoRows] = await pool.query(
    `SELECT matricula, nome, ativo, empresa
       FROM qrcod_2023
      WHERE matricula = ?
      LIMIT 1`,
    [destino]
  );
  if (destinoRows.length === 0) {
    throw new Error(`Matrícula de destino ${destino} não encontrada no cadastro de funcionários`);
  }

  const normalizados = normalizarFiltros({ dataInicio, dataFim, provedor, empresasistema });
  const { where, params } = montarWhere(normalizados);

  // Guarda os pares conta/empresa afetados para registrar o alias de matrícula
  // e assim impedir que importações futuras voltem a gravar a matrícula antiga.
  const [pares] = await pool.query(
    `SELECT DISTINCT m.empresa_config_id, m.empresasistema
       ${FROM_ORFAOS}
      WHERE ${where} AND m.matricula = ?`,
    [...params, origem]
  );

  const [resultado] = await pool.query(
    `UPDATE marcacoes_ponto m
       LEFT JOIN qrcod_2023 q ON q.matricula = m.matricula
        SET m.matricula = ?
      WHERE ${where} AND m.matricula = ?`,
    [destino, ...params, origem]
  );

  const atualizadas = Number(resultado?.affectedRows) || 0;

  if (atualizadas > 0) {
    try {
      for (const par of pares) {
        await pool.query(
          `INSERT INTO matricula_alias_ponto
             (empresa_config_id, empresasistema, matricula_origem, matricula_destino, criado_por)
           VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             matricula_destino = VALUES(matricula_destino),
             criado_por = VALUES(criado_por)`,
          [par.empresa_config_id, par.empresasistema, origem, destino, usuario || null]
        );
      }
    } catch (erro) {
      console.error('[Marcações sem cadastro] Falha ao registrar alias de matrícula:', erro?.message || erro);
    }
  }

  if (atualizadas > 0) {
    try {
      await pool.query(
        `INSERT INTO audit_log (usuario, acao, tabela, registro_id, dados_antigos, dados_novos)
         VALUES (?, 'UPDATE', 'marcacoes_ponto', NULL, ?, ?)`,
        [
          usuario || null,
          JSON.stringify({
            matricula: origem,
            filtros: {
              dataInicio: normalizados.periodo.dataInicio,
              dataFim: normalizados.periodo.dataFim,
              empresasistema: normalizados.empresasistema,
              provedor: normalizados.provedor || null,
            },
          }),
          JSON.stringify({ matricula: destino, matriculas_atualizadas: atualizadas }),
        ]
      );
    } catch (erro) {
      console.error('[Marcações sem cadastro] Falha ao registrar auditoria:', erro?.message || erro);
    }
  }

  return {
    matriculaOrigem: origem,
    matriculaDestino: destino,
    destino: destinoRows[0],
    atualizadas,
  };
}

module.exports = {
  listarMarcacoesSemCadastro,
  listarPontosMatriculaSemCadastro,
  gerarCsvMarcacoesSemCadastro,
  reatribuirMarcacoesSemCadastro,
  periodoResolvido,
  normalizarFiltros,
  montarWhere,
};
