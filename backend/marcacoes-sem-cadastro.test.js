/**
 * Testes de apoio da tela de marcações sem cadastro. Não usam banco.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  periodoResolvido,
  normalizarFiltros,
  montarWhere,
  gerarCsvMarcacoesSemCadastro,
} = require('./marcacoes-sem-cadastro');
const { aplicarAliasesMatricula } = require('./exata-sync');

test('periodoResolvido usa o intervalo informado', () => {
  const periodo = periodoResolvido('2026-11-01', '2026-11-30');
  assert.equal(periodo.dataInicio, '2026-11-01');
  assert.equal(periodo.dataFim, '2026-11-30');
  assert.equal(periodo.inicio, '2026-11-01 00:00:00');
  assert.equal(periodo.fimExclusivo, '2026-12-01 00:00:00');
});

test('periodoResolvido sem datas usa os últimos 30 dias', () => {
  const periodo = periodoResolvido();
  const diff = (new Date(periodo.dataFim) - new Date(periodo.dataInicio)) / 86400000;
  assert.equal(diff, 30);
});

test('normalizarFiltros aplica limites e normaliza provedor', () => {
  const filtros = normalizarFiltros({ porPagina: 9999, pagina: 0, provedor: ' EXATA ', busca: ' 1519 ' });
  assert.equal(filtros.porPagina, 200);
  assert.equal(filtros.pagina, 1);
  assert.equal(filtros.provedor, 'exata');
  assert.equal(filtros.busca, '1519');
});

test('montarWhere inclui busca por matrícula, CPF ou PIS', () => {
  const filtros = normalizarFiltros({ busca: '1519', dataInicio: '2026-11-01', dataFim: '2026-11-30' });
  const { where, params } = montarWhere(filtros);
  assert.match(where, /q\.id IS NULL/);
  assert.match(where, /m\.matricula LIKE \?/);
  assert.equal(params.length, 5);
});

test('aplicarAliasesMatricula troca apenas matrículas mapeadas', () => {
  const rows = [
    { matricula: '1519', nsr: 1 },
    { matricula: '14000139', nsr: 2 },
  ];
  aplicarAliasesMatricula(rows, new Map([['1519', '14000139']]));
  assert.equal(rows[0].matricula, '14000139');
  assert.equal(rows[1].matricula, '14000139');
});

test('gerarCsvMarcacoesSemCadastro exporta grupos e resumo', () => {
  const csv = gerarCsvMarcacoesSemCadastro({
    periodo: { dataInicio: '2026-11-01', dataFim: '2026-11-30' },
    resumo: {
      total_matriculas: 1,
      total_marcacoes: 2,
      por_provedor: { exata: 2 },
    },
    itens: [{
      matricula: '1519',
      nome_exata: 'ROGERIO DE OLIVEIRA',
      cpf: '41877534862',
      pis: '16525633231',
      total: 2,
      primeiro_ponto: '2026-11-24 05:47:00',
      ultimo_ponto: '2026-11-24 21:28:00',
      provedores: ['exata'],
      empresasistemas: [1],
      total_reps: 1,
      sugestao: { matricula: '14000139', nome: 'ROGERIO DE OLIVEIRA', ativo: 1, empresa: 'Mix Porto Feliz' },
    }],
  });

  const linhas = csv.split('\r\n');
  assert.match(linhas[0], /^Matrícula;Nome na Exata/);
  assert.match(linhas[1], /1519;ROGERIO DE OLIVEIRA/);
  assert.match(linhas[1], /14000139/);
  assert.ok(linhas.some((linha) => linha === 'Matrículas sem cadastro;1'));
});
