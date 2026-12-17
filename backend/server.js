const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const { createProxyMiddleware } = require('http-proxy-middleware');
const whatsapp = require('./whatsapp');
const relatorio = require('./relatorio');
const { createPontoApi, getBaseUrl } = require('./ponto-api');
const { createPontoSync } = require('./ponto-sync');
const { createPontoVinculos } = require('./ponto-vinculos');
const { createPontoAfd } = require('./ponto-afd');
const { createRelatoriosConsolidados } = require('./relatorios-consolidados');
const { createPontoWebhooks } = require('./ponto-webhooks');
const { createExataApi } = require('./exata-api');
const { createExataSync } = require('./exata-sync');
const { consultarMarcacoesLocais, toMarcacaoDto } = require('./marcacoes-locais');
const marcacoesSemCadastro = require('./marcacoes-sem-cadastro');
const { ensureMatriculaAliasPontoSchema } = require('./exata-schema');

// Carrega backend/.env (Node 20.12+). Se o arquivo não existir, usa o ambiente do processo.
try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch {
  // .env é opcional; em produção as variáveis podem vir do ambiente.
}

const app = express();
const PORT = Number(process.env.PORT) || 3001;

// Configuração do banco de dados (via variáveis de ambiente)
const dbConfig = {
  host: process.env.DB_HOST || '192.168.200.136',
  port: Number(process.env.DB_PORT) || 3306,
  database: process.env.DB_NAME || 'dnpmix',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  charset: 'utf8mb4',
  multipleStatements: true
};

// Middleware
app.use(cors());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

// 1. Configuração do Proxy para a API externa (Ponto Certificado)
// Usamos uma função de filtro para decidir o que vai para o proxy e o que é local
// Reserva tempo para consultas grandes: a API externa pode demorar em períodos longos.
const PROXY_TIMEOUT_MS = 10 * 60 * 1000;

const apiProxy = createProxyMiddleware({
  target: getBaseUrl(),
  changeOrigin: true,
  secure: true,
  proxyTimeout: PROXY_TIMEOUT_MS,
  timeout: PROXY_TIMEOUT_MS,
  pathRewrite: {
    '^/api': '/Api.svc' // Agora sim o regex vai encontrar o /api no início do path
  },
  on: {
    proxyReq: (proxyReq, req) => {
      console.log(`[Proxy] ${req.method} ${req.url} -> ${proxyReq.path}`);
    },
    error: (err, req, res) => {
      console.error('[Proxy Error]', err.code || '', err.message || err);
      if (res && typeof res.writeHead === 'function') {
        if (!res.headersSent) {
          res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        res.end(JSON.stringify({
          success: false,
          error: 'Tempo esgotado ao consultar o servidor externo. Tente novamente ou reduza o período.'
        }));
      } else if (res && typeof res.destroy === 'function') {
        res.destroy();
      }
    }
  }
});

// 2. Middleware de roteamento: Proxy vs Local
app.use((req, res, next) => {
  // Se não começar com /api, não é do nosso interesse aqui (vai para estáticos)
  if (!req.url.startsWith('/api')) {
    return next();
  }

  // Lista de prefixos das nossas rotas locais (excluem o /api inicial no teste de string)
  const localPrefixes = ['/api/auth', '/api/comments', '/api/marcacoes', '/api/employee', '/api/employees', '/api/health', '/api/audit-logs', '/api/empresas-config', '/api/sincronizacao', '/api/empresas', '/api/locais', '/api/relogios', '/api/relatorios-agendados', '/api/relatorios', '/api/afd', '/api/webhooks', '/api/whatsapp'];
  const isLocal = localPrefixes.some(prefix => req.url.startsWith(prefix));
  
  if (isLocal) {
    next(); // Vai para o express.json() e depois para as rotas definidas abaixo
  } else {
    // É uma rota da API externa (ex: /api/StartSession)
    apiProxy(req, res, next);
  }
});

// 3. Parser de JSON (Apenas para rotas locais)
app.use(express.json({ limit: '10mb' }));

// Pool de conexões
let pool;
let pontoApi;
let pontoSync;
let pontoVinculos;
let pontoAfd;
let relatoriosConsolidados;
let pontoWebhooks;
let exataSync;

async function initializeDatabase() {
  try {
    pool = mysql.createPool(dbConfig);
    pontoApi = createPontoApi(pool);
    pontoSync = createPontoSync({ pool, pontoApi });
    pontoVinculos = createPontoVinculos({ pool, pontoApi });
    pontoAfd = createPontoAfd({ pool, pontoApi });
    relatoriosConsolidados = createRelatoriosConsolidados({ pool });
    pontoWebhooks = createPontoWebhooks({ pool, pontoApi });
    exataSync = createExataSync({ pool, exataApi: createExataApi() });
    await pontoSync.ensureSchema();
    await pontoVinculos.ensureSchema();
    await pontoAfd.ensureSchema();
    await pontoWebhooks.ensureSchema();

    // Criar tabela de auditoria se não existir
    await pool.query(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id INT AUTO_INCREMENT PRIMARY KEY,
        usuario VARCHAR(100),
        acao VARCHAR(50),
        tabela VARCHAR(50),
        registro_id INT,
        dados_antigos JSON,
        dados_novos JSON,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_usuario (usuario),
        INDEX idx_acao (acao),
        INDEX idx_tabela (tabela),
        INDEX idx_timestamp (timestamp)
      )
    `);
    
    // Garantir que a coluna acao tenha tamanho suficiente (correção de erro de truncamento)
    await pool.query('ALTER TABLE audit_log MODIFY COLUMN acao VARCHAR(50)');
    console.log('Tabela audit_log verificada/criada com sucesso');

    // Adicionar coluna matricula_funcionario em audit_log se ainda não existir
    try {
      await pool.query('ALTER TABLE audit_log ADD COLUMN matricula_funcionario VARCHAR(50) NULL AFTER registro_id');
      console.log('Coluna matricula_funcionario adicionada à tabela audit_log');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }

    // Índice para matricula_funcionario
    try {
      await pool.query('CREATE INDEX idx_matricula_funcionario ON audit_log (matricula_funcionario)');
    } catch (e) {
      if (!e.message?.includes('Duplicate key name')) throw e;
    }

    // Backfill: extrair matrícula do JSON para registros existentes
    try {
      await pool.query(`
        UPDATE audit_log
        SET matricula_funcionario = COALESCE(
          NULLIF(JSON_UNQUOTE(JSON_EXTRACT(dados_novos, '$.matricula')), ''),
          NULLIF(JSON_UNQUOTE(JSON_EXTRACT(dados_antigos, '$.matricula')), ''),
          NULLIF(JSON_UNQUOTE(JSON_EXTRACT(dados_novos, '$.matricula_funcionario')), ''),
          NULLIF(JSON_UNQUOTE(JSON_EXTRACT(dados_antigos, '$.matricula_funcionario')), '')
        )
        WHERE matricula_funcionario IS NULL
      `);
      console.log('Backfill de matricula_funcionario concluído');
    } catch (e) {
      console.error('Erro no backfill de matricula_funcionario:', e.message);
    }

    // Adicionar coluna data_admissao em qrcod_2023 se ainda não existir
    try {
      await pool.query('ALTER TABLE qrcod_2023 ADD COLUMN data_admissao DATE NULL');
      console.log('Coluna data_admissao adicionada à tabela qrcod_2023');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }

    try {
      await pool.query('ALTER TABLE qrcod_2023 ADD COLUMN data_fim_experiencia DATE NULL');
      console.log('Coluna data_fim_experiencia adicionada à tabela qrcod_2023');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }

    try {
      await pool.query("ALTER TABLE qrcod_2023 ADD COLUMN bate_ponto TINYINT(1) NOT NULL DEFAULT 1");
      console.log('Coluna bate_ponto adicionada à tabela qrcod_2023');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }

    // Criar tabela de configuração de empresas da API
    await pool.query(`
      CREATE TABLE IF NOT EXISTS empresas_config (
        id        INT AUTO_INCREMENT PRIMARY KEY,
        nome      VARCHAR(100) NOT NULL,
        email     VARCHAR(100) NOT NULL,
        senha     VARCHAR(100) NOT NULL,
        chave     VARCHAR(100) NOT NULL,
        ativo     TINYINT(1) NOT NULL DEFAULT 1,
        provedor  VARCHAR(20) NOT NULL DEFAULT 'pontocertificado',
        criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uk_chave (chave)
      )
    `);
    console.log('Tabela empresas_config verificada/criada com sucesso');

    // Migrações da integração ExataWeb (idempotentes). Executadas depois de
    // empresas_config e marcacoes_ponto existirem.
    await exataSync.ensureSchema();

    // Migração: empresa inicial opcional, configurada por variáveis de ambiente.
    // Nunca deixe credenciais fixas no código.
    const seedEmpresa = {
      nome: process.env.SEED_EMPRESA_NOME,
      email: process.env.SEED_EMPRESA_EMAIL,
      senha: process.env.SEED_EMPRESA_SENHA,
      chave: process.env.SEED_EMPRESA_CHAVE,
    };
    if (seedEmpresa.nome && seedEmpresa.email && seedEmpresa.senha && seedEmpresa.chave) {
      await pool.query(
        `INSERT IGNORE INTO empresas_config (nome, email, senha, chave) VALUES (?, ?, ?, ?)`,
        [seedEmpresa.nome, seedEmpresa.email, seedEmpresa.senha, seedEmpresa.chave]
      );
    }

    // Criar tabela de empresas (para vincular funcionários)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS empresas (
        id        INT AUTO_INCREMENT PRIMARY KEY,
        nome      VARCHAR(255) NOT NULL,
        ativo     TINYINT(1) NOT NULL DEFAULT 1,
        criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uk_empresas_nome (nome)
      )
    `);
    console.log('Tabela empresas verificada/criada com sucesso');

    // Adicionar coluna logo em empresas se não existir (path ou base64 data URL)
    try {
      await pool.query('ALTER TABLE empresas ADD COLUMN logo LONGTEXT NULL');
      console.log('Coluna logo adicionada à tabela empresas');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }

    // Criar tabela de locais
    await pool.query(`
      CREATE TABLE IF NOT EXISTS locais (
        id        INT AUTO_INCREMENT PRIMARY KEY,
        nome      VARCHAR(255) NOT NULL,
        ativo     TINYINT(1) NOT NULL DEFAULT 1,
        criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uk_locais_nome (nome)
      )
    `);
    console.log('Tabela locais verificada/criada com sucesso');

    // Inserir empresa e local "Mix Porto Feliz" (seed inicial)
    await pool.query(`INSERT IGNORE INTO empresas (nome) VALUES (?)`, ['MIX PORTO FELIZ']);
    await pool.query(`INSERT IGNORE INTO locais (nome) VALUES (?)`, ['MIX PORTO FELIZ']);
    console.log('Empresa e local "MIX PORTO FELIZ" verificados/inseridos');

    // Adicionar coluna empresa_id em qrcod_2023
    try {
      await pool.query('ALTER TABLE qrcod_2023 ADD COLUMN empresa_id INT NULL');
      console.log('Coluna empresa_id adicionada à tabela qrcod_2023');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }

    // Adicionar coluna local_id em qrcod_2023
    try {
      await pool.query('ALTER TABLE qrcod_2023 ADD COLUMN local_id INT NULL');
      console.log('Coluna local_id adicionada à tabela qrcod_2023');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }

    // Migrar empresas distintas da coluna varchar para a tabela empresas
    await pool.query(`
      INSERT IGNORE INTO empresas (nome)
      SELECT DISTINCT empresa FROM qrcod_2023
      WHERE empresa IS NOT NULL AND empresa != ''
    `);

    // Migrar locais distintos da coluna varchar para a tabela locais
    await pool.query(`
      INSERT IGNORE INTO locais (nome)
      SELECT DISTINCT local FROM qrcod_2023
      WHERE local IS NOT NULL AND local != ''
    `);

    // Preencher empresa_id onde ainda não está definido
    await pool.query(`
      UPDATE qrcod_2023 q
      JOIN empresas e ON q.empresa = e.nome
      SET q.empresa_id = e.id
      WHERE q.empresa_id IS NULL AND q.empresa IS NOT NULL AND q.empresa != ''
    `);

    // Preencher local_id onde ainda não está definido
    await pool.query(`
      UPDATE qrcod_2023 q
      JOIN locais l ON q.local = l.nome
      SET q.local_id = l.id
      WHERE q.local_id IS NULL AND q.local IS NOT NULL AND q.local != ''
    `);
    console.log('Migração de empresa_id e local_id concluída');

    // Vincular logo da empresa Porto de Areia Canaã (seed inicial)
    await pool.query(
      `UPDATE empresas SET logo = '/images/Porto de areia canaa.jpeg' WHERE nome LIKE '%Porto de Areia%' AND nome LIKE '%Cana%'`
    );

    // Criar tabela de comentários se não existir
    await pool.query(`
      CREATE TABLE IF NOT EXISTS comentario_dia (
        id INT AUTO_INCREMENT PRIMARY KEY,
        matricula_funcionario VARCHAR(50) NOT NULL,
        data DATE NOT NULL,
        comentario TEXT NOT NULL,
        criado_por VARCHAR(100),
        criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_matricula_data (matricula_funcionario, data)
      )
    `);
    console.log('Tabela comentario_dia verificada/criada com sucesso');

    // Criar tabela de pontos manuais se não existir
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ponto_manual (
        id INT AUTO_INCREMENT PRIMARY KEY,
        matricula_funcionario VARCHAR(50) NOT NULL,
        data DATE NOT NULL,
        hora TIME NOT NULL,
        criado_por VARCHAR(100),
        criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY unique_ponto_manual (matricula_funcionario, data, hora)
      )
    `);
    console.log('Tabela ponto_manual verificada/criada com sucesso');
    
    // Criar tabela de eventos/status fixos se não existir
    await pool.query(`
      CREATE TABLE IF NOT EXISTS evento_funcionario (
        id INT AUTO_INCREMENT PRIMARY KEY,
        matricula_funcionario VARCHAR(50) NOT NULL,
        data_inicio DATE NOT NULL,
        data_fim DATE NOT NULL,
        tipo_evento VARCHAR(50) NOT NULL,
        detalhes TEXT NULL,
        categoria ENUM('PERIODO', 'FIXO') DEFAULT 'PERIODO',
        criado_por VARCHAR(100),
        criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_matricula_periodo (matricula_funcionario, data_inicio, data_fim),
        INDEX idx_categoria (categoria)
      )
    `);

    // Adicionar coluna detalhes em evento_funcionario se não existir
    try {
      await pool.query('ALTER TABLE evento_funcionario ADD COLUMN detalhes TEXT NULL AFTER tipo_evento');
      console.log('Coluna detalhes adicionada à tabela evento_funcionario');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }
    console.log('Tabela evento_funcionario verificada/criada com sucesso');

    // Renomear status 'Atraso Confirmado' para 'Descontar Atraso' em registros existentes
    try {
      const [renameResult] = await pool.query(
        "UPDATE evento_funcionario SET tipo_evento = 'Descontar Atraso' WHERE tipo_evento = 'Atraso Confirmado'"
      );
      if (renameResult.affectedRows > 0) {
        console.log(`Migração: ${renameResult.affectedRows} evento(s) 'Atraso Confirmado' renomeados para 'Descontar Atraso'`);
      }
    } catch (e) {
      console.error("Erro ao migrar 'Atraso Confirmado' para 'Descontar Atraso':", e.message);
    }

    // Criar tabela de marcações desconsideradas se não existir
    await pool.query(`
      CREATE TABLE IF NOT EXISTS marcacao_desconsiderada (
        id INT AUTO_INCREMENT PRIMARY KEY,
        matricula_funcionario VARCHAR(50) NOT NULL,
        data DATE NOT NULL,
        marcacao_id INT, -- Para pontos manuais
        nsr INT, -- Para pontos automáticos
        relogio_ns VARCHAR(50), -- Para pontos automáticos
        criado_por VARCHAR(100),
        criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY unique_marcacao (matricula_funcionario, data, marcacao_id, nsr, relogio_ns)
      )
    `);
    console.log('Tabela marcacao_desconsiderada verificada/criada com sucesso');

    // Adicionar coluna hora em marcacao_desconsiderada se ainda não existir
    try {
      await pool.query('ALTER TABLE marcacao_desconsiderada ADD COLUMN hora TIME NULL AFTER relogio_ns');
      console.log('Coluna hora adicionada à tabela marcacao_desconsiderada');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }

    // Adicionar coluna data_marcacao em audit_log se ainda não existir
    try {
      await pool.query('ALTER TABLE audit_log ADD COLUMN data_marcacao DATE NULL AFTER matricula_funcionario');
      console.log('Coluna data_marcacao adicionada à tabela audit_log');
    } catch (e) {
      if (!e.message?.includes('Duplicate column name')) throw e;
    }

    // Backfill: extrair data_marcacao do JSON para registros existentes
    try {
      await pool.query(`
        UPDATE audit_log
        SET data_marcacao = COALESCE(
          STR_TO_DATE(SUBSTRING(JSON_UNQUOTE(JSON_EXTRACT(dados_novos, '$.data')), 1, 10), '%Y-%m-%d'),
          STR_TO_DATE(SUBSTRING(JSON_UNQUOTE(JSON_EXTRACT(dados_antigos, '$.data')), 1, 10), '%Y-%m-%d'),
          STR_TO_DATE(SUBSTRING(JSON_UNQUOTE(JSON_EXTRACT(dados_novos, '$.dataInicio')), 1, 10), '%Y-%m-%d'),
          STR_TO_DATE(SUBSTRING(JSON_UNQUOTE(JSON_EXTRACT(dados_antigos, '$.data_inicio')), 1, 10), '%Y-%m-%d'),
          STR_TO_DATE(SUBSTRING(JSON_UNQUOTE(JSON_EXTRACT(dados_novos, '$.data')), 1, 10), '%d/%m/%Y'),
          STR_TO_DATE(SUBSTRING(JSON_UNQUOTE(JSON_EXTRACT(dados_antigos, '$.data')), 1, 10), '%d/%m/%Y')
        )
        WHERE data_marcacao IS NULL
      `);
      console.log('Backfill de data_marcacao concluído');
    } catch (e) {
      console.error('Erro no backfill de data_marcacao:', e.message);
    }

    // Criar tabela de relogios se não existir
    await pool.query(`
      CREATE TABLE IF NOT EXISTS relogios (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        num_serie     VARCHAR(50) NOT NULL,
        descricao     VARCHAR(255) NOT NULL,
        status        INT DEFAULT 1,
        data_criacao  VARCHAR(50) NULL,
        criado_em     DATETIME DEFAULT CURRENT_TIMESTAMP,
        atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_num_serie (num_serie)
      )
    `);
    console.log('Tabela relogios verificada/criada com sucesso');

    // Adicionar coluna ativo se não existir
    try {
      await pool.query(`ALTER TABLE relogios ADD COLUMN ativo TINYINT(1) DEFAULT 1`);
      console.log('Coluna ativo adicionada à tabela relogios');
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME') {
        console.log('Coluna ativo já existe na tabela relogios');
      } else {
        console.error('Erro ao adicionar coluna ativo:', e.message);
      }
    }

    // Criar tabela de relacionamento relogio x funcionario se não existir
    await pool.query(`
      CREATE TABLE IF NOT EXISTS relogio_funcionario (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        relogio_id    INT NOT NULL,
        matricula     VARCHAR(50) NOT NULL,
        status        INT DEFAULT 1,
        criado_em     DATETIME DEFAULT CURRENT_TIMESTAMP,
        atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_relogio_matricula (relogio_id, matricula),
        INDEX idx_matricula (matricula),
        INDEX idx_relogio_id (relogio_id)
      )
    `);
    console.log('Tabela relogio_funcionario verificada/criada com sucesso');

    // Criar tabela de relatórios agendados (envio por WhatsApp)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS relatorio_agendado (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        nome            VARCHAR(255) NOT NULL,
        status          TEXT NULL,
        empresa_id      INT NULL,
        empresa_nome    VARCHAR(255) NULL,
        local_id        INT NULL,
        local_nome      VARCHAR(255) NULL,
        dias_semana     VARCHAR(20) NOT NULL DEFAULT '1,2,3,4,5,6',
        hora            CHAR(5) NOT NULL DEFAULT '09:00',
        dia_referencia  TINYINT NOT NULL DEFAULT 0,
        numeros         TEXT NULL,
        ativo           TINYINT(1) NOT NULL DEFAULT 1,
        ultimo_envio    DATETIME NULL,
        criado_por      VARCHAR(100),
        criado_em       DATETIME DEFAULT CURRENT_TIMESTAMP,
        atualizado_em   DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);
    console.log('Tabela relatorio_agendado verificada/criada com sucesso');

    console.log('Pool de conexões MySQL criado com sucesso');
  } catch (error) {
    console.error('Erro ao inicializar banco de dados:', error);
    process.exit(1);
  }
}

// Helper para criar logs de auditoria
async function createAuditLog(usuario, acao, tabela, registroId, dadosAntigos, dadosNovos, matriculaFuncionario = null) {
  try {
    // Extrair matrícula dos dados se não foi passada explicitamente
    if (!matriculaFuncionario) {
      matriculaFuncionario = (dadosNovos && dadosNovos.matricula) ||
                              (dadosAntigos && dadosAntigos.matricula) ||
                              (dadosNovos && dadosNovos.matricula_funcionario) ||
                              (dadosAntigos && dadosAntigos.matricula_funcionario) ||
                              null;
    }

    // Extrair data da marcação dos dados (prioridade para o campo 'data', depois 'dataInicio'/'data_inicio')
    let dataMarcacao = null;
    const src = dadosNovos || dadosAntigos;
    if (src) {
      const raw = src.data || src.dataInicio || src.data_inicio;
      if (raw) {
        // O campo pode vir como objeto Date (do MySQL) ou string. Em ambos os
        // casos normalizamos para YYYY-MM-DD. Para Date, usamos a data UTC pois
        // os valores são armazenados como meia-noite local convertida para UTC.
        if (raw instanceof Date) {
          dataMarcacao = !isNaN(raw.getTime()) ? raw.toISOString().substring(0, 10) : null;
        } else {
          // String: aceita "YYYY-MM-DD..." ou ISO; tenta parsear se necessário.
          const s = String(raw);
          if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
            dataMarcacao = s.substring(0, 10);
          } else {
            const d = new Date(s);
            dataMarcacao = !isNaN(d.getTime()) ? d.toISOString().substring(0, 10) : null;
          }
        }
      }
    }

    await pool.query(`
      INSERT INTO audit_log (usuario, acao, tabela, registro_id, matricula_funcionario, data_marcacao, dados_antigos, dados_novos)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      usuario,
      acao,
      tabela,
      registroId,
      matriculaFuncionario,
      dataMarcacao,
      dadosAntigos ? JSON.stringify(dadosAntigos) : null,
      dadosNovos ? JSON.stringify(dadosNovos) : null
    ]);
  } catch (error) {
    console.error('Erro ao criar log de auditoria:', error);
    // Não lançamos erro aqui para não travar a operação principal
  }
}

/**
 * Valida e normaliza uma data no formato YYYY-MM-DD ou DD/MM/YYYY.
 * Retorna a data no formato YYYY-MM-DD ou null se inválida.
 */
function parseAndValidateDate(dateStr) {
  if (!dateStr) return null;
  const s = String(dateStr).trim();

  // Formato DD/MM/YYYY
  const dm = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dm) {
    const d = parseInt(dm[1], 10);
    const m = parseInt(dm[2], 10);
    const y = parseInt(dm[3], 10);
    if (y < 1900 || y > 2100) return null;
    const dt = new Date(y, m - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  // Formato YYYY-MM-DD
  const ym = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (ym) {
    const y = parseInt(ym[1], 10);
    const m = parseInt(ym[2], 10);
    const d = parseInt(ym[3], 10);
    if (y < 1900 || y > 2100) return null;
    if (m < 1 || m > 12) return null;
    if (d < 1 || d > 31) return null;
    const dt = new Date(y, m - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  return null;
}

// Rota para salvar um novo comentário
app.post('/api/comments', async (req, res) => {
  const { matricula, data, comentario, criadoPor } = req.body;

  if (!matricula || !data || !comentario) {
    return res.status(400).json({ success: false, error: 'Matrícula, data e comentário são obrigatórios' });
  }

  try {
    const [result] = await pool.query(`
      INSERT INTO comentario_dia (matricula_funcionario, data, comentario, criado_por)
      VALUES (?, ?, ?, ?)
    `, [matricula, data, comentario, criadoPor]);

    await createAuditLog(criadoPor, 'CREATE', 'comentario_dia', result.insertId, null, { matricula, data, comentario });

    res.json({ success: true, message: 'Comentário salvo com sucesso' });
  } catch (error) {
    console.error('Erro ao salvar comentário:', error);
    res.status(500).json({ success: false, error: 'Erro ao salvar comentário' });
  }
});

// Rota para buscar comentários em lote
app.post('/api/comments/batch', async (req, res) => {
  const { matriculas, dataInicio, dataFim } = req.body;

  if (!Array.isArray(matriculas) || matriculas.length === 0 || !dataInicio || !dataFim) {
    return res.status(400).json({ success: false, error: 'Parâmetros inválidos' });
  }

  try {
    const placeholders = matriculas.map(() => '?').join(',');
    const [rows] = await pool.query(`
      SELECT matricula_funcionario, DATE_FORMAT(data, '%Y-%m-%d') as data, comentario, criado_por, criado_em
      FROM comentario_dia
      WHERE matricula_funcionario IN (${placeholders})
      AND data BETWEEN ? AND ?
      ORDER BY criado_em ASC
    `, [...matriculas, dataInicio, dataFim]);
    res.json({ success: true, comments: rows });
  } catch (error) {
    console.error('Erro ao buscar comentários:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar comentários' });
  }
});

// Rota unificada de leitura das marcações locais.
// Devolve todos os pontos do período, de todos os funcionários e de qualquer
// origem (Ponto Certificado/Stefanini ou ExataWeb), sem exigir configuração de
// API, empresa ou provedor no frontend.
app.post('/api/marcacoes/periodo', async (req, res) => {
  const { dataInicio, dataFim, matriculaFuncionario, numSerieRelogio } = req.body || {};

  if (!dataInicio || !dataFim) {
    return res.status(400).json({ success: false, error: 'Informe dataInicio e dataFim' });
  }

  try {
    const rows = await consultarMarcacoesLocais(pool, {
      dataInicio,
      dataFim,
      matriculaFuncionario,
      numSerieRelogio,
    });

    const porOrigem = rows.reduce((acc, row) => {
      const origem = row.provedor || 'desconhecido';
      acc[origem] = (acc[origem] || 0) + 1;
      return acc;
    }, {});
    const resumo = Object.entries(porOrigem)
      .map(([origem, total]) => `${origem}=${total}`)
      .join(' ');

    console.log(
      `[Marcações] período=${dataInicio}..${dataFim} ` +
      `matricula=${matriculaFuncionario || 'TODOS'} relogio=${numSerieRelogio || 'TODOS'} ` +
      `total=${rows.length}${resumo ? ` ${resumo}` : ''}`
    );

    res.json({
      success: true,
      total: rows.length,
      porOrigem,
      marcacoes: rows.map(toMarcacaoDto),
    });
  } catch (error) {
    console.error('Erro ao consultar marcações locais:', error);
    res.status(400).json({ success: false, error: error.message || 'Erro ao consultar marcações' });
  }
});

// ── Marcações sem cadastro de funcionário ───────────────────────────────────
// Lista matrículas que possuem marcações no período mas não existem em
// `qrcod_2023`. É o caso de pontos que "sobem" com matrícula provisória do REP
// ou que ficaram com a matrícula antiga após uma troca no cadastro da Exata.

// GET /api/marcacoes/sem-cadastro
// Query: dataInicio, dataFim, provedor, empresasistema, busca, pagina, porPagina, formato=json|csv
app.get('/api/marcacoes/sem-cadastro', async (req, res) => {
  try {
    const formato = String(req.query.formato || '').toLowerCase();
    const resultado = await marcacoesSemCadastro.listarMarcacoesSemCadastro(pool, {
      dataInicio: req.query.dataInicio,
      dataFim: req.query.dataFim,
      provedor: req.query.provedor,
      empresasistema: req.query.empresasistema,
      busca: req.query.busca,
      pagina: req.query.pagina,
      porPagina: req.query.porPagina,
      semPaginacao: formato === 'csv',
    });

    if (formato === 'csv') {
      const csv = marcacoesSemCadastro.gerarCsvMarcacoesSemCadastro(resultado);
      const nome = 'marcacoes-sem-cadastro.csv';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
      return res.send(`\uFEFF${csv}`);
    }

    res.json({ success: true, ...resultado });
  } catch (error) {
    console.error('Erro ao listar marcações sem cadastro:', error);
    res.status(400).json({
      success: false,
      error: error.message || 'Erro ao listar marcações sem cadastro',
    });
  }
});

// GET /api/marcacoes/sem-cadastro/pontos?matricula=...
// Detalha as marcações individuais de uma matrícula sem cadastro.
app.get('/api/marcacoes/sem-cadastro/pontos', async (req, res) => {
  try {
    const resultado = await marcacoesSemCadastro.listarPontosMatriculaSemCadastro(
      pool,
      req.query.matricula,
      {
        dataInicio: req.query.dataInicio,
        dataFim: req.query.dataFim,
        provedor: req.query.provedor,
        empresasistema: req.query.empresasistema,
      }
    );
    res.json({ success: true, ...resultado });
  } catch (error) {
    console.error('Erro ao detalhar marcações sem cadastro:', error);
    res.status(400).json({
      success: false,
      error: error.message || 'Erro ao detalhar marcações sem cadastro',
    });
  }
});

// POST /api/marcacoes/sem-cadastro/reatribuir
// Body: { matriculaOrigem, matriculaDestino, dataInicio?, dataFim?, provedor?, empresasistema?, usuario? }
app.post('/api/marcacoes/sem-cadastro/reatribuir', async (req, res) => {
  const {
    matriculaOrigem,
    matriculaDestino,
    dataInicio,
    dataFim,
    provedor,
    empresasistema,
    usuario,
  } = req.body || {};

  try {
    if (pool) await ensureMatriculaAliasPontoSchema(pool);
    const resultado = await marcacoesSemCadastro.reatribuirMarcacoesSemCadastro(pool, {
      matriculaOrigem,
      matriculaDestino,
      dataInicio,
      dataFim,
      provedor,
      empresasistema,
      usuario,
    });
    console.log(
      `[Marcações sem cadastro] ${resultado.matriculaOrigem} -> ${resultado.matriculaDestino}: ` +
      `${resultado.atualizadas} marcação(ões) reatribuída(s)`
    );
    res.json({ success: true, ...resultado });
  } catch (error) {
    console.error('Erro ao reatribuir marcações sem cadastro:', error);
    res.status(400).json({
      success: false,
      error: error.message || 'Erro ao reatribuir marcações sem cadastro',
    });
  }
});

// Rota para salvar ponto manual
app.post('/api/marcacoes/manual', async (req, res) => {
  const { matricula, data, hora, criadoPor } = req.body;

  if (!matricula || !data || !hora) {
    return res.status(400).json({ success: false, error: 'Matrícula, data e hora são obrigatórios' });
  }

  try {
    const [result] = await pool.query(`
      INSERT IGNORE INTO ponto_manual (matricula_funcionario, data, hora, criado_por)
      VALUES (?, ?, ?, ?)
    `, [matricula, data, hora, criadoPor]);

    if (result.affectedRows === 0) {
      return res.status(200).json({ success: true, message: 'Este ponto já existe e foi ignorado', ignored: true });
    }

    await createAuditLog(criadoPor, 'CREATE', 'ponto_manual', result.insertId, null, { matricula, data, hora });

    res.json({ success: true, message: 'Ponto manual inserido com sucesso' });
  } catch (error) {
    console.error('Erro ao inserir ponto manual:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, error: 'Este ponto já foi inserido' });
    }
    res.status(500).json({ success: false, error: 'Erro ao inserir ponto manual' });
  }
});

// Rota para inserir múltiplos pontos manuais com comentário
app.post('/api/marcacoes/manual/batch-insert', async (req, res) => {
  const { matriculas, data, hora, comentario, criadoPor, commentDate } = req.body;

  if (!Array.isArray(matriculas) || matriculas.length === 0 || !data || !hora) {
    return res.status(400).json({ success: false, error: 'Parâmetros inválidos' });
  }

  const results = {
    success: [],
    errors: []
  };

  try {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      for (const matricula of matriculas) {
        try {
          // 1. Inserir Ponto Manual (Ignora se duplicado)
          const [pontoResult] = await connection.query(`
            INSERT IGNORE INTO ponto_manual (matricula_funcionario, data, hora, criado_por)
            VALUES (?, ?, ?, ?)
          `, [matricula, data, hora, criadoPor]);

          if (pontoResult.affectedRows > 0) {
            await createAuditLog(criadoPor, 'CREATE', 'ponto_manual', pontoResult.insertId, null, { matricula, data, hora });
          }

          // 2. Inserir Comentário se existir
          if (comentario && comentario.trim()) {
            const [commentResult] = await connection.query(`
              INSERT INTO comentario_dia (matricula_funcionario, data, comentario, criado_por)
              VALUES (?, ?, ?, ?)
            `, [matricula, commentDate || data, comentario, criadoPor]);

            await createAuditLog(criadoPor, 'CREATE', 'comentario_dia', commentResult.insertId, null, { matricula, data, comentario });
          }

          results.success.push(matricula);
        } catch (err) {
          console.error(`Erro ao processar matrícula ${matricula}:`, err);
          results.errors.push({ matricula, error: 'Erro interno' });
        }
      }

      await connection.commit();
      res.json({ 
        success: results.errors.length === 0, 
        message: `${results.success.length} pontos inseridos com sucesso`,
        results 
      });
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  } catch (error) {
    console.error('Erro na transação de batch insert:', error);
    res.status(500).json({ success: false, error: 'Erro ao processar inserção em lote' });
  }
});

// Rota para buscar pontos manuais em lote
app.post('/api/marcacoes/manual/batch', async (req, res) => {
  const { matriculas, dataInicio, dataFim } = req.body;

  if (!Array.isArray(matriculas) || matriculas.length === 0 || !dataInicio || !dataFim) {
    return res.status(400).json({ success: false, error: 'Parâmetros inválidos' });
  }

  try {
    const placeholders = matriculas.map(() => '?').join(',');
    const query = `
      SELECT id, matricula_funcionario, DATE_FORMAT(data, '%Y-%m-%d') as data, TIME_FORMAT(hora, '%H:%i') as hora, criado_por, criado_em
      FROM ponto_manual
      WHERE matricula_funcionario IN (${placeholders})
      AND data BETWEEN ? AND ?
    `;

    const [rows] = await pool.query(query, [...matriculas, dataInicio, dataFim]);
    res.json({ success: true, points: rows });
  } catch (error) {
    console.error('Erro ao buscar pontos manuais:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar pontos manuais' });
  }
});

// Rota para buscar histórico de 7 dias de um funcionário
app.get('/api/employee/:matricula/history', async (req, res) => {
  const { matricula } = req.params;
  
  try {
    // Calcula data de 7 dias atrás
    const today = new Date();
    const sevenDaysAgo = new Date(today);
    sevenDaysAgo.setDate(today.getDate() - 7);
    
    const dataFim = today.toISOString().split('T')[0];
    const dataInicio = sevenDaysAgo.toISOString().split('T')[0];
    
    // Nota: Marcações automáticas são buscadas pelo frontend diretamente da API externa
    const marcacoes = [];
    
    // Buscar pontos manuais dos últimos 7 dias
    const [pontosManuais] = await pool.query(
      `SELECT id, DATE_FORMAT(data, '%Y-%m-%d') as data, TIME_FORMAT(hora, '%H:%i') as hora, criado_por, criado_em
       FROM ponto_manual 
       WHERE matricula_funcionario = ? 
       AND data BETWEEN ? AND ?
       ORDER BY data ASC, hora ASC`,
      [matricula, dataInicio, dataFim]
    );
    
    // Buscar comentários dos últimos 7 dias
    const [comentarios] = await pool.query(
      `SELECT DATE_FORMAT(data, '%Y-%m-%d') as data, comentario, criado_por, criado_em
       FROM comentario_dia 
       WHERE matricula_funcionario = ? 
       AND data BETWEEN ? AND ?
       ORDER BY data ASC, criado_em ASC`,
      [matricula, dataInicio, dataFim]
    );

    // Buscar eventos nos últimos 7 dias
    const [eventos] = await pool.query(
      `SELECT id, DATE_FORMAT(data_inicio, '%Y-%m-%d') as data_inicio, DATE_FORMAT(data_fim, '%Y-%m-%d') as data_fim, tipo_evento, detalhes, criado_por
       FROM evento_funcionario
       WHERE matricula_funcionario = ?
       AND (
         (data_inicio BETWEEN ? AND ?) OR
         (data_fim BETWEEN ? AND ?) OR
         (? BETWEEN data_inicio AND data_fim)
       )
       ORDER BY criado_em DESC`,
      [matricula, dataInicio, dataFim, dataInicio, dataFim, dataInicio]
    );

    // Buscar pontos desconsiderados nos últimos 7 dias
    const [ignoredPoints] = await pool.query(
      `SELECT DATE_FORMAT(data, '%Y-%m-%d') as data, marcacao_id, nsr, relogio_ns
       FROM marcacao_desconsiderada
       WHERE matricula_funcionario = ?
       AND data BETWEEN ? AND ?`,
      [matricula, dataInicio, dataFim]
    );
    
    res.json({
      success: true,
      history: {
        marcacoes,
        pontosManuais,
        comentarios,
        eventos,
        ignoredPoints
      }
    });
  } catch (error) {
    console.error('Erro ao buscar histórico:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar histórico' });
  }
});

// Query helper para funcionários com JOIN de empresas e locais
const EMPLOYEE_SELECT = `
  SELECT q.id, q.matricula,
         q.empresa_id, COALESCE(e.nome, q.empresa, '') AS empresa,
         q.local_id,   COALESCE(l.nome, q.\`local\`, '') AS \`local\`,
         q.nome, q.cargo, q.ativo, q.trabalha_sabado, q.bate_ponto, q.data_admissao, q.data_fim_experiencia
  FROM qrcod_2023 q
  LEFT JOIN empresas e ON q.empresa_id = e.id
  LEFT JOIN locais   l ON q.local_id   = l.id
`;

// Rota para buscar nome do funcionário por matrícula
app.get('/api/employee/:matricula', async (req, res) => {
  const { matricula } = req.params;

  try {
    const [rows] = await pool.query(
      `${EMPLOYEE_SELECT} WHERE q.matricula = ?`,
      [matricula]
    );

    if (rows.length > 0) {
      res.json({
        success: true,
        employee: rows[0]
      });
    } else {
      res.json({
        success: false,
        employee: null,
        message: 'nome nao encontrado'
      });
    }
  } catch (error) {
    console.error('Erro ao buscar funcionário:', error);
    res.status(500).json({
      success: false,
      error: 'Erro ao buscar funcionário no banco de dados'
    });
  }
});

// Rota para buscar múltiplos funcionários por matrícula
app.post('/api/employees/batch', async (req, res) => {
  const { matriculas } = req.body;

  if (!Array.isArray(matriculas) || matriculas.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'Matrícula inválida ou vazia'
    });
  }

  try {
    const placeholders = matriculas.map(() => '?').join(',');
    const [rows] = await pool.query(
      `${EMPLOYEE_SELECT} WHERE q.matricula IN (${placeholders})`,
      matriculas
    );

    // Criar um mapa de matrícula -> {nome, empresa, local, cargo}
    const employeeMap = {};
    rows.forEach(row => {
      employeeMap[row.matricula] = { 
        nome: row.nome, 
        empresa: row.empresa, 
        trabalha_sabado: row.trabalha_sabado, 
        bate_ponto: row.bate_ponto,
        local: row.local || '', 
        cargo: row.cargo || '',
        data_admissao: row.data_admissao,
        data_fim_experiencia: row.data_fim_experiencia
      };
    });

    // Para cada matrícula solicitada, retornar dados ou fallback
    const result = matriculas.map(matricula => {
      const data = employeeMap[matricula];
      return {
        matricula,
        nome: data ? data.nome : 'nome nao encontrado',
        empresa: data ? data.empresa : '',
        trabalha_sabado: data ? data.trabalha_sabado : 1,
        bate_ponto: data ? data.bate_ponto : 1,
        local: data ? data.local : '',
        cargo: data ? data.cargo : '',
        data_admissao: data ? data.data_admissao : null,
        data_fim_experiencia: data ? data.data_fim_experiencia : null
      };
    });

    res.json({
      success: true,
      employees: result
    });
  } catch (error) {
    console.error('Erro ao buscar funcionários:', error);
    res.status(500).json({
      success: false,
      error: 'Erro ao buscar funcionários no banco de dados'
    });
  }
});

// Rota para buscar todos os funcionários (ativos e inativos)
app.get('/api/employees', async (req, res) => {
  try {
    const [rows] = await pool.query(`${EMPLOYEE_SELECT} ORDER BY q.nome ASC`);

    res.json({
      success: true,
      employees: rows,
      count: rows.length
    });
  } catch (error) {
    console.error('Erro ao buscar funcionários:', error);
    res.status(500).json({
      success: false,
      error: 'Erro ao buscar funcionários no banco de dados'
    });
  }
});

// Rota para criar novo funcionário
app.post('/api/employees', async (req, res) => {
  const { matricula, empresa_id, local_id, nome, cargo, ativo, trabalha_sabado, bate_ponto, data_admissao, data_fim_experiencia } = req.body;

  if (!matricula || !nome) {
    return res.status(400).json({
      success: false,
      error: 'Matrícula e nome são obrigatórios'
    });
  }

  const dataAdmissaoVal = parseAndValidateDate(data_admissao);
  const dataFimExpVal   = parseAndValidateDate(data_fim_experiencia);

  if (data_admissao && !dataAdmissaoVal) {
    return res.status(400).json({
      success: false,
      error: `Data de admissão inválida: ${data_admissao}`
    });
  }
  if (data_fim_experiencia && !dataFimExpVal) {
    return res.status(400).json({
      success: false,
      error: `Data de fim de experiência inválida: ${data_fim_experiencia}`
    });
  }

  try {
    // Buscar nomes para preencher colunas varchar (compatibilidade)
    let empresaNome = '';
    let localNome   = '';
    if (empresa_id) {
      const [[emp]] = await pool.query('SELECT nome FROM empresas WHERE id = ?', [empresa_id]);
      empresaNome = emp?.nome || '';
    }
    if (local_id) {
      const [[loc]] = await pool.query('SELECT nome FROM locais WHERE id = ?', [local_id]);
      localNome = loc?.nome || '';
    }

    const [result] = await pool.query(
      'INSERT INTO qrcod_2023 (matricula, empresa_id, empresa, local_id, local, nome, cargo, ativo, trabalha_sabado, bate_ponto, data_admissao, data_fim_experiencia) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [matricula, empresa_id || null, empresaNome, local_id || null, localNome, nome, cargo || '', ativo !== undefined ? ativo : 1, trabalha_sabado !== undefined ? trabalha_sabado : 1, bate_ponto !== undefined ? bate_ponto : 1, dataAdmissaoVal, dataFimExpVal]
    );

    // Buscar o funcionário criado para retornar
    const [rows] = await pool.query(
      `${EMPLOYEE_SELECT} WHERE q.id = ?`,
      [result.insertId]
    );

    res.json({
      success: true,
      employee: rows[0],
      message: 'Funcionário criado com sucesso'
    });
  } catch (error) {
    console.error('Erro ao criar funcionário:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({
        success: false,
        error: 'Matrícula já cadastrada'
      });
    }
    res.status(500).json({
      success: false,
      error: 'Erro ao criar funcionário no banco de dados'
    });
  }
});

// Rota para atualizar funcionário
app.put('/api/employees/:id', async (req, res) => {
  const { id } = req.params;
  const { matricula, empresa_id, local_id, nome, cargo, ativo, trabalha_sabado, bate_ponto, data_admissao, data_fim_experiencia } = req.body;

  if (!matricula || !nome) {
    return res.status(400).json({
      success: false,
      error: 'Matrícula e nome são obrigatórios'
    });
  }

  const dataAdmissaoVal = parseAndValidateDate(data_admissao);
  const dataFimExpVal   = parseAndValidateDate(data_fim_experiencia);

  if (data_admissao && !dataAdmissaoVal) {
    return res.status(400).json({
      success: false,
      error: `Data de admissão inválida: ${data_admissao}`
    });
  }
  if (data_fim_experiencia && !dataFimExpVal) {
    return res.status(400).json({
      success: false,
      error: `Data de fim de experiência inválida: ${data_fim_experiencia}`
    });
  }

  try {
    // Buscar nomes para preencher colunas varchar (compatibilidade)
    let empresaNome = '';
    let localNome   = '';
    if (empresa_id) {
      const [[emp]] = await pool.query('SELECT nome FROM empresas WHERE id = ?', [empresa_id]);
      empresaNome = emp?.nome || '';
    }
    if (local_id) {
      const [[loc]] = await pool.query('SELECT nome FROM locais WHERE id = ?', [local_id]);
      localNome = loc?.nome || '';
    }

    await pool.query(
      'UPDATE qrcod_2023 SET matricula=?, empresa_id=?, empresa=?, local_id=?, local=?, nome=?, cargo=?, ativo=?, trabalha_sabado=?, bate_ponto=?, data_admissao=?, data_fim_experiencia=?, origem_exata=0 WHERE id=?',
      [matricula, empresa_id || null, empresaNome, local_id || null, localNome, nome, cargo || '', ativo !== undefined ? ativo : 1, trabalha_sabado !== undefined ? trabalha_sabado : 1, bate_ponto !== undefined ? bate_ponto : 1, dataAdmissaoVal, dataFimExpVal, id]
    );

    // Buscar o funcionário atualizado
    const [rows] = await pool.query(
      `${EMPLOYEE_SELECT} WHERE q.id = ?`,
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Funcionário não encontrado'
      });
    }

    res.json({
      success: true,
      employee: rows[0],
      message: 'Funcionário atualizado com sucesso'
    });
  } catch (error) {
    console.error('Erro ao atualizar funcionário:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({
        success: false,
        error: 'Matrícula já cadastrada'
      });
    }
    res.status(500).json({
      success: false,
      error: 'Erro ao atualizar funcionário no banco de dados'
    });
  }
});

// Rota para deletar funcionário
app.delete('/api/employees/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const [result] = await pool.query(
      'DELETE FROM qrcod_2023 WHERE id = ?',
      [id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        error: 'Funcionário não encontrado'
      });
    }

    res.json({
      success: true,
      message: 'Funcionário deletado com sucesso'
    });
  } catch (error) {
    console.error('Erro ao deletar funcionário:', error);
    res.status(500).json({
      success: false,
      error: 'Erro ao deletar funcionário no banco de dados'
    });
  }
});

// Rota para atualizar ponto manual
app.put('/api/marcacoes/manual/:id', async (req, res) => {
  const { id } = req.params;
  const { hora, criadoPor } = req.body;

  if (!hora) {
    return res.status(400).json({ success: false, error: 'Hora é obrigatória' });
  }

  try {
    // Buscar dados antigos para o log
    const [oldRows] = await pool.query('SELECT * FROM ponto_manual WHERE id = ?', [id]);
    
    const [result] = await pool.query(
      'UPDATE ponto_manual SET hora = ?, criado_por = ? WHERE id = ?',
      [hora, criadoPor, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Ponto manual não encontrado' });
    }

    if (oldRows.length > 0) {
      await createAuditLog(criadoPor, 'UPDATE', 'ponto_manual', id, oldRows[0], { ...oldRows[0], hora, criado_por: criadoPor });
    }

    res.json({ success: true, message: 'Ponto manual atualizado com sucesso' });
  } catch (error) {
    console.error('Erro ao atualizar ponto manual:', error);
    res.status(500).json({ success: false, error: 'Erro ao atualizar ponto manual' });
  }
});

// Rota para deletar ponto manual
app.delete('/api/marcacoes/manual/:id', async (req, res) => {
  const { id } = req.params;
  const { criadoPor } = req.body; // Passado no corpo da requisição DELETE

  try {
    // Buscar dados antigos para o log
    const [oldRows] = await pool.query('SELECT * FROM ponto_manual WHERE id = ?', [id]);

    const [result] = await pool.query(
      'DELETE FROM ponto_manual WHERE id = ?',
      [id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Ponto manual não encontrado' });
    }

    if (oldRows.length > 0) {
      await createAuditLog(criadoPor || 'Desconhecido', 'DELETE', 'ponto_manual', id, oldRows[0], null);
    }

    res.json({ success: true, message: 'Ponto manual deletado com sucesso' });
  } catch (error) {
    console.error('Erro ao deletar ponto manual:', error);
    res.status(500).json({ success: false, error: 'Erro ao deletar ponto manual' });
  }
});

// Rota para buscar todos os funcionários ativos (ativo=1)
app.get('/api/employees/active', async (req, res) => {
  try {
    const [rows] = await pool.query(`${EMPLOYEE_SELECT} WHERE q.ativo = 1`);

    res.json({
      success: true,
      employees: rows,
      count: rows.length
    });
  } catch (error) {
    console.error('Erro ao buscar funcionários ativos:', error);
    res.status(500).json({
      success: false,
      error: 'Erro ao buscar funcionários ativos no banco de dados'
    });
  }
});

// Rota para desativar funcionários em lote
app.post('/api/employees/batch-deactivate', async (req, res) => {
  const { ids } = req.body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ success: false, error: 'IDs inválidos' });
  }

  try {
    const placeholders = ids.map(() => '?').join(',');
    await pool.query(
      `UPDATE qrcod_2023 SET ativo = 0 WHERE id IN (${placeholders})`,
      ids
    );

    res.json({ success: true, message: 'Funcionários desativados com sucesso' });
  } catch (error) {
    console.error('Erro ao desativar funcionários em lote:', error);
    res.status(500).json({ success: false, error: 'Erro ao desativar funcionários no banco de dados' });
  }
});

// ── Sessões do portal ──────────────────────────────────────────────────────
// O navegador recebe apenas um token de sessão opaco. O código de acesso
// (credencial real) nunca é enviado de volta ao cliente nem gravado em cookie.
const AUTH_SESSION_TTL_MS = (() => {
  const value = Number(process.env.AUTH_SESSION_TTL_MS);
  return Number.isFinite(value) && value > 0 ? value : 12 * 60 * 60 * 1000;
})();
const authSessions = new Map(); // token -> { userName, expiresAt }

function createAuthSession(userName) {
  const token = crypto.randomBytes(32).toString('hex');
  authSessions.set(token, { userName, expiresAt: Date.now() + AUTH_SESSION_TTL_MS });
  return token;
}

function readAuthSession(token) {
  if (!token) return null;
  const session = authSessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    authSessions.delete(token);
    return null;
  }
  return session;
}

// Limpeza periódica para não acumular sessões expiradas em memória.
setInterval(() => {
  const now = Date.now();
  for (const [token, session] of authSessions) {
    if (session.expiresAt <= now) authSessions.delete(token);
  }
}, 10 * 60 * 1000).unref?.();

// Rota de Login (Autenticação pelo Banco de Dados)
app.post('/api/auth/login', async (req, res) => {
  const { accessCode } = req.body;

  if (!accessCode) {
    return res.status(400).json({ success: false, error: 'Código de acesso é obrigatório' });
  }

  try {
    const [rows] = await pool.query(
      'SELECT codigo_acesso, nome_usuario, ativo FROM login_apontamento WHERE codigo_acesso = ? AND ativo = 1',
      [accessCode]
    );

    if (rows.length > 0) {
      const sessionToken = createAuthSession(rows[0].nome_usuario);
      res.json({
        success: true,
        sessionToken,
        user: {
          userName: rows[0].nome_usuario
        }
      });
    } else {
      res.status(401).json({
        success: false,
        message: 'Código de acesso inválido ou usuário inativo'
      });
    }
  } catch (error) {
    console.error('Erro na autenticação:', error);
    res.status(500).json({
      success: false,
      error: 'Erro interno ao processar login'
    });
  }
});

// Valida um token de sessão existente (login automático via cookie).
app.post('/api/auth/session', (req, res) => {
  const { sessionToken } = req.body || {};
  const session = readAuthSession(sessionToken);
  if (!session) {
    return res.status(401).json({ success: false, message: 'Sessão inválida ou expirada' });
  }
  res.json({ success: true, user: { userName: session.userName } });
});

// Encerra a sessão no servidor.
app.post('/api/auth/logout', (req, res) => {
  const { sessionToken } = req.body || {};
  if (sessionToken) authSessions.delete(sessionToken);
  res.json({ success: true });
});

// Rota para buscar todos os usuários administradores
app.get('/api/auth/users', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT nome_usuario FROM login_apontamento WHERE ativo = 1 ORDER BY nome_usuario ASC');
    res.json({ success: true, users: rows.map(r => r.nome_usuario) });
  } catch (error) {
    console.error('Erro ao buscar usuários:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar usuários' });
  }
});

// --- Rota de Auditoria ---
app.get('/api/audit-logs', async (req, res) => {
  const { dataInicio, dataFim, usuario, acao, tabela, matricula } = req.query;
  
  try {
    let query = `
      SELECT a.id, a.usuario, a.acao, a.tabela, a.registro_id, a.dados_antigos, a.dados_novos, 
             a.matricula_funcionario,
             COALESCE(f.nome, '') as nome_funcionario,
             DATE_FORMAT(a.timestamp, '%Y-%m-%d %H:%i:%s') as timestamp 
      FROM audit_log a
      LEFT JOIN qrcod_2023 f ON a.matricula_funcionario = f.matricula
      WHERE 1=1
    `;
    const params = [];

    if (dataInicio) {
      query += " AND a.timestamp >= ?";
      params.push(`${dataInicio} 00:00:00`);
    }
    if (dataFim) {
      query += " AND a.timestamp <= ?";
      params.push(`${dataFim} 23:59:59`);
    }
    if (usuario) {
      const userList = Array.isArray(usuario) ? usuario : [usuario];
      if (userList.length > 0) {
        const placeholders = userList.map(() => '?').join(',');
        query += ` AND a.usuario IN (${placeholders})`;
        params.push(...userList);
      }
    }
    if (acao) {
      query += " AND a.acao = ?";
      params.push(acao);
    }
    if (tabela) {
      const tabelaList = Array.isArray(tabela) ? tabela : [tabela];
      if (tabelaList.length > 0) {
        const placeholders = tabelaList.map(() => '?').join(',');
        query += ` AND a.tabela IN (${placeholders})`;
        params.push(...tabelaList);
      }
    }
    if (matricula) {
      const matriculaList = Array.isArray(matricula) ? matricula : [matricula];
      if (matriculaList.length > 0) {
        const placeholders = matriculaList.map(() => '?').join(',');
        query += ` AND a.matricula_funcionario IN (${placeholders})`;
        params.push(...matriculaList);
      }
    }

    query += " ORDER BY a.timestamp DESC LIMIT 500";

    const [rows] = await pool.query(query, params);
    res.json({ success: true, logs: rows });
  } catch (error) {
    console.error('Erro ao buscar logs de auditoria:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar logs de auditoria' });
  }
});

// Ações de usuários por dia de referência (usado no filtro de usuário dos relatórios).
// Diferente de /api/audit-logs, filtra pela data do dia afetado (data_marcacao), não
// pelo momento em que a ação foi registrada, e não aplica o limite de 500 linhas.
app.post('/api/relatorios/acoes-usuario', async (req, res) => {
  const { dataInicio, dataFim, usuarios } = req.body || {};

  if (!dataInicio || !dataFim) {
    return res.status(400).json({ success: false, error: 'Informe dataInicio e dataFim' });
  }

  const userList = (Array.isArray(usuarios) ? usuarios : [usuarios])
    .map((u) => String(u || '').trim())
    .filter(Boolean);

  if (userList.length === 0) {
    return res.json({ success: true, logs: [] });
  }

  try {
    const tabelas = ['ponto_manual', 'comentario_dia', 'marcacao_desconsiderada'];
    const tabelaPlaceholders = tabelas.map(() => '?').join(',');
    const userPlaceholders = userList.map(() => '?').join(',');

    const [rows] = await pool.query(
      `SELECT id, usuario, acao, tabela, registro_id, matricula_funcionario,
              DATE_FORMAT(data_marcacao, '%Y-%m-%d') AS data_marcacao,
              dados_antigos, dados_novos,
              DATE_FORMAT(timestamp, '%Y-%m-%d %H:%i:%s') AS timestamp
       FROM audit_log
       WHERE tabela IN (${tabelaPlaceholders})
         AND data_marcacao BETWEEN ? AND ?
         AND usuario IN (${userPlaceholders})
       ORDER BY timestamp ASC, id ASC`,
      [...tabelas, dataInicio, dataFim, ...userList]
    );

    res.json({ success: true, logs: rows });
  } catch (error) {
    console.error('Erro ao buscar ações por usuário:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar ações por usuário' });
  }
});

// --- Rotas de Eventos (Status Fixos) ---

// Rota para salvar um novo evento (afastamento, férias, etc)
app.post('/api/employees/events', async (req, res) => {
  const { matricula, dataInicio, dataFim, tipoEvento, criadoPor, categoria, detalhes } = req.body;

  if (!matricula || !dataInicio || !dataFim || !tipoEvento) {
    return res.status(400).json({ success: false, error: 'Matrícula, data início/fim e tipo de evento são obrigatórios' });
  }

  try {
    const [result] = await pool.query(`
      INSERT INTO evento_funcionario (matricula_funcionario, data_inicio, data_fim, tipo_evento, criado_por, categoria, detalhes)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [matricula, dataInicio, dataFim, tipoEvento, criadoPor, categoria || 'PERIODO', detalhes || '']);

    await createAuditLog(criadoPor, 'CREATE', 'evento_funcionario', result.insertId, null, { matricula, dataInicio, dataFim, tipoEvento, categoria, detalhes });

    res.json({ success: true, message: 'Evento salvo com sucesso' });
  } catch (error) {
    console.error('Erro ao salvar evento:', error);
    res.status(500).json({ success: false, error: 'Erro ao salvar evento' });
  }
});

// Rota para buscar todos os eventos (para a aba Eventos)
app.get('/api/employees/events/all', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT 
        e.id, 
        e.matricula_funcionario, 
        f.nome as nome_funcionario,
        DATE_FORMAT(e.data_inicio, '%Y-%m-%d') as data_inicio, 
        DATE_FORMAT(e.data_fim, '%Y-%m-%d') as data_fim, 
        e.tipo_evento, 
        e.detalhes,
        e.categoria,
        e.criado_por, 
        DATE_FORMAT(e.criado_em, '%Y-%m-%d %H:%i:%s') as criado_em
      FROM evento_funcionario e
      LEFT JOIN qrcod_2023 f ON e.matricula_funcionario = f.matricula
      WHERE e.categoria = 'PERIODO'
      ORDER BY e.criado_em DESC
    `);
    res.json({ success: true, events: rows });
  } catch (error) {
    console.error('Erro ao buscar todos os eventos:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar eventos' });
  }
});

// Rota para atualizar um evento
app.put('/api/employees/events/:id', async (req, res) => {
  const { id } = req.params;
  const { dataInicio, dataFim, tipoEvento, criadoPor, detalhes } = req.body;

  try {
    const [oldRows] = await pool.query('SELECT * FROM evento_funcionario WHERE id = ?', [id]);
    
    await pool.query(`
      UPDATE evento_funcionario 
      SET data_inicio = ?, data_fim = ?, tipo_evento = ?, detalhes = ?
      WHERE id = ?
    `, [dataInicio, dataFim, tipoEvento, detalhes || '', id]);

    if (oldRows.length > 0) {
      await createAuditLog(criadoPor, 'UPDATE', 'evento_funcionario', id, oldRows[0], { dataInicio, dataFim, tipoEvento, detalhes });
    }

    res.json({ success: true, message: 'Evento atualizado com sucesso' });
  } catch (error) {
    console.error('Erro ao atualizar evento:', error);
    res.status(500).json({ success: false, error: 'Erro ao atualizar evento' });
  }
});

// Rota para deletar evento
app.delete('/api/employees/events/:id', async (req, res) => {
  const { id } = req.params;
  const { criadoPor } = req.body;

  try {
    const [oldRows] = await pool.query('SELECT * FROM evento_funcionario WHERE id = ?', [id]);
    
    const [result] = await pool.query(
      'DELETE FROM evento_funcionario WHERE id = ?',
      [id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Evento não encontrado' });
    }

    if (oldRows.length > 0) {
      await createAuditLog(criadoPor || 'Desconhecido', 'DELETE', 'evento_funcionario', id, oldRows[0], null);
    }

    res.json({ success: true, message: 'Evento deletado com sucesso' });
  } catch (error) {
    console.error('Erro ao deletar evento:', error);
    res.status(500).json({ success: false, error: 'Erro ao deletar evento' });
  }
});

// Rota para buscar eventos em lote
app.post('/api/employees/events/batch', async (req, res) => {
  const { matriculas, dataInicio, dataFim } = req.body;

  if (!Array.isArray(matriculas) || matriculas.length === 0 || !dataInicio || !dataFim) {
    return res.status(400).json({ success: false, error: 'Parâmetros inválidos' });
  }

  try {
    const placeholders = matriculas.map(() => '?').join(',');
    const [rows] = await pool.query(`
      SELECT 
        id,
        matricula_funcionario, 
        DATE_FORMAT(data_inicio, '%Y-%m-%d') as data_inicio, 
        DATE_FORMAT(data_fim, '%Y-%m-%d') as data_fim, 
        tipo_evento, 
        detalhes,
        categoria,
        criado_por, 
        criado_em
      FROM evento_funcionario
      WHERE matricula_funcionario IN (${placeholders})
      AND (
        (data_inicio BETWEEN ? AND ?) OR
        (data_fim BETWEEN ? AND ?) OR
        (? BETWEEN data_inicio AND data_fim)
      )
      ORDER BY criado_em DESC
    `, [...matriculas, dataInicio, dataFim, dataInicio, dataFim, dataInicio]);
    res.json({ success: true, events: rows });
  } catch (error) {
    console.error('Erro ao buscar eventos:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar eventos' });
  }
});

// --- Rotas de Marcações Desconsideradas ---

// Rota para alternar status de "desconsiderar" de um ponto
app.post('/api/marcacoes/desconsiderar', async (req, res) => {
  const { matricula, data, marcacaoId, nsr, relogioNs, hora, criadoPor, desconsiderar } = req.body;

  if (!matricula || !data || (marcacaoId === undefined && nsr === undefined)) {
    return res.status(400).json({ success: false, error: 'Parâmetros insuficientes' });
  }

  try {
    if (desconsiderar) {
      // Inserir na tabela de desconsiderados
      await pool.query(`
        INSERT IGNORE INTO marcacao_desconsiderada 
        (matricula_funcionario, data, marcacao_id, nsr, relogio_ns, hora, criado_por)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, [matricula, data, marcacaoId || null, nsr || null, relogioNs || null, hora || null, criadoPor]);

      await createAuditLog(criadoPor, 'IGNORE_POINT', 'marcacao_desconsiderada', null, null, { matricula, data, marcacaoId, nsr, relogioNs });
    } else {
      // Remover da tabela de desconsiderados
      await pool.query(`
        DELETE FROM marcacao_desconsiderada 
        WHERE matricula_funcionario = ? AND data = ? 
        AND (marcacao_id = ? OR (nsr = ? AND relogio_ns = ?))
      `, [matricula, data, marcacaoId || null, nsr || null, relogioNs || null]);

      await createAuditLog(criadoPor, 'UNIGNORE_POINT', 'marcacao_desconsiderada', null, { matricula, data, marcacaoId, nsr, relogioNs }, null);
    }

    res.json({ success: true, message: 'Status de desconsideração atualizado' });
  } catch (error) {
    console.error('Erro ao atualizar status de desconsideração:', error);
    res.status(500).json({ success: false, error: 'Erro ao processar solicitação' });
  }
});

// Rota para buscar marcações desconsideradas em lote
app.post('/api/marcacoes/desconsiderar/batch', async (req, res) => {
  const { matriculas, dataInicio, dataFim } = req.body;

  if (!Array.isArray(matriculas) || matriculas.length === 0 || !dataInicio || !dataFim) {
    return res.status(400).json({ success: false, error: 'Parâmetros inválidos' });
  }

  try {
    const placeholders = matriculas.map(() => '?').join(',');
    const [rows] = await pool.query(`
      SELECT 
        matricula_funcionario, 
        DATE_FORMAT(data, '%Y-%m-%d') as data, 
        marcacao_id, 
        nsr, 
        relogio_ns,
        TIME_FORMAT(hora, '%H:%i:%s') as hora
      FROM marcacao_desconsiderada
      WHERE matricula_funcionario IN (${placeholders})
      AND data BETWEEN ? AND ?
    `, [...matriculas, dataInicio, dataFim]);
    res.json({ success: true, ignoredPoints: rows });
  } catch (error) {
    console.error('Erro ao buscar marcações desconsideradas:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar marcações desconsideradas' });
  }
});

// ── Histórico de Ações ──────────────────────────────────────────────────────

function formatAuditAction(entry) {
  const { acao, tabela, dados_novos, dados_antigos } = entry;
  const usuario = entry.usuario || 'Sistema';

  try {
    const dn = dados_novos ? (typeof dados_novos === 'string' ? JSON.parse(dados_novos) : dados_novos) : null;
    const da = dados_antigos ? (typeof dados_antigos === 'string' ? JSON.parse(dados_antigos) : dados_antigos) : null;

    if (tabela === 'comentario_dia' && acao === 'CREATE') {
      return { criado_por: usuario, acao: 'Adicionou um comentário', criado_em: entry.timestamp };
    }
    if (tabela === 'ponto_manual') {
      if (acao === 'CREATE' && dn && dn.hora) {
        return { criado_por: usuario, acao: `Inseriu ponto ${dn.hora}`, criado_em: entry.timestamp };
      }
      if (acao === 'UPDATE' && dn && dn.hora && da && da.hora) {
        const hAntiga = da.hora.substring(0, 5);
        return { criado_por: usuario, acao: `Alterou ponto de ${hAntiga} para ${dn.hora}`, criado_em: entry.timestamp };
      }
      if (acao === 'DELETE' && da && da.hora) {
        return { criado_por: usuario, acao: `Removeu ponto ${da.hora.substring(0, 5)}`, criado_em: entry.timestamp };
      }
    }
    if (tabela === 'evento_funcionario') {
      if (acao === 'CREATE' && dn && dn.tipoEvento) {
        return { criado_por: usuario, acao: `Lançou status ${dn.tipoEvento}${dn.categoria === 'FIXO' ? '' : ''}`, criado_em: entry.timestamp };
      }
      if (acao === 'DELETE' && da && da.tipo_evento) {
        return { criado_por: usuario, acao: `Removeu status ${da.tipo_evento}`, criado_em: entry.timestamp };
      }
    }
    if (tabela === 'marcacao_desconsiderada') {
      if (acao === 'IGNORE_POINT') {
        return { criado_por: usuario, acao: 'Desconsiderou ponto', criado_em: entry.timestamp };
      }
      if (acao === 'UNIGNORE_POINT') {
        return { criado_por: usuario, acao: 'Reconsiderou ponto', criado_em: entry.timestamp };
      }
    }
  } catch (e) {
    // fallback
  }

  return { criado_por: usuario, acao: `${acao} em ${tabela}`, criado_em: entry.timestamp };
}

// Rota para buscar histórico de ações via audit_log
app.post('/api/marcacoes/historico/batch', async (req, res) => {
  const { matriculas, dataInicio, dataFim } = req.body;

  if (!Array.isArray(matriculas) || matriculas.length === 0 || !dataInicio || !dataFim) {
    return res.status(400).json({ success: false, error: 'Parâmetros inválidos' });
  }

  try {
    const placeholders = matriculas.map(() => '?').join(',');
    const dataInicioStr = String(dataInicio).substring(0, 10);
    const dataFimStr = String(dataFim).substring(0, 10);
    const [rows] = await pool.query(`
      SELECT usuario, acao, tabela, dados_novos, dados_antigos,
             DATE_FORMAT(timestamp, '%Y-%m-%dT%T') as timestamp
      FROM audit_log
      WHERE matricula_funcionario IN (${placeholders})
      AND (
        data_marcacao BETWEEN ? AND ?
        OR JSON_UNQUOTE(JSON_EXTRACT(dados_novos, '$.data')) BETWEEN ? AND ?
        OR JSON_UNQUOTE(JSON_EXTRACT(dados_antigos, '$.data')) BETWEEN ? AND ?
        OR JSON_UNQUOTE(JSON_EXTRACT(dados_novos, '$.dataInicio')) BETWEEN ? AND ?
        OR JSON_UNQUOTE(JSON_EXTRACT(dados_antigos, '$.data_inicio')) BETWEEN ? AND ?
      )
      AND tabela IN ('comentario_dia', 'ponto_manual', 'evento_funcionario', 'marcacao_desconsiderada')
      ORDER BY timestamp ASC
    `, [...matriculas, dataInicioStr, dataFimStr, dataInicioStr, dataFimStr, dataInicioStr, dataFimStr, dataInicioStr, dataFimStr, dataInicioStr, dataFimStr]);

    const history = rows.map(formatAuditAction);
    res.json({ success: true, history });
  } catch (error) {
    console.error('Erro ao buscar histórico:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar histórico' });
  }
});

// ── Empresas (funcionários) ────────────────────────────────────────────────

app.get('/api/empresas', async (req, res) => {
  const all = req.query.all === 'true';
  try {
    const [rows] = await pool.query(
      all
        ? 'SELECT id, nome, ativo, logo FROM empresas ORDER BY nome ASC'
        : 'SELECT id, nome, ativo, logo FROM empresas WHERE ativo = 1 ORDER BY nome ASC'
    );
    res.json({ success: true, empresas: rows });
  } catch (e) {
    console.error('Erro ao listar empresas:', e);
    res.status(500).json({ success: false, error: 'Erro ao listar empresas' });
  }
});

app.post('/api/empresas', async (req, res) => {
  const { nome, logo } = req.body;
  if (!nome?.trim()) return res.status(400).json({ success: false, error: 'Nome é obrigatório' });
  try {
    const [result] = await pool.query('INSERT INTO empresas (nome, logo) VALUES (?, ?)', [nome.trim(), logo || null]);
    const [rows] = await pool.query('SELECT id, nome, ativo, logo FROM empresas WHERE id = ?', [result.insertId]);
    res.json({ success: true, empresa: rows[0], message: 'Empresa criada com sucesso' });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(400).json({ success: false, error: 'Empresa já cadastrada' });
    console.error('Erro ao criar empresa:', e);
    res.status(500).json({ success: false, error: 'Erro ao criar empresa' });
  }
});

app.put('/api/empresas/:id', async (req, res) => {
  const { id } = req.params;
  const { nome, ativo, logo } = req.body;
  if (!nome?.trim()) return res.status(400).json({ success: false, error: 'Nome é obrigatório' });
  try {
    if (logo !== undefined) {
      // null/'' remove o logo; string preenche; undefined mantém o atual
      await pool.query('UPDATE empresas SET nome = ?, ativo = ?, logo = ? WHERE id = ?', [nome.trim(), ativo !== undefined ? ativo : 1, logo || null, id]);
    } else {
      await pool.query('UPDATE empresas SET nome = ?, ativo = ? WHERE id = ?', [nome.trim(), ativo !== undefined ? ativo : 1, id]);
    }
    const [rows] = await pool.query('SELECT id, nome, ativo, logo FROM empresas WHERE id = ?', [id]);
    res.json({ success: true, empresa: rows[0], message: 'Empresa atualizada com sucesso' });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(400).json({ success: false, error: 'Empresa já cadastrada' });
    console.error('Erro ao atualizar empresa:', e);
    res.status(500).json({ success: false, error: 'Erro ao atualizar empresa' });
  }
});

app.delete('/api/empresas/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('UPDATE empresas SET ativo = 0 WHERE id = ?', [id]);
    res.json({ success: true, message: 'Empresa desativada com sucesso' });
  } catch (e) {
    console.error('Erro ao desativar empresa:', e);
    res.status(500).json({ success: false, error: 'Erro ao desativar empresa' });
  }
});

// ── Locais ─────────────────────────────────────────────────────────────────

app.get('/api/locais', async (req, res) => {
  const all = req.query.all === 'true';
  try {
    const [rows] = await pool.query(
      all
        ? 'SELECT id, nome, ativo FROM locais ORDER BY nome ASC'
        : 'SELECT id, nome, ativo FROM locais WHERE ativo = 1 ORDER BY nome ASC'
    );
    res.json({ success: true, locais: rows });
  } catch (e) {
    console.error('Erro ao listar locais:', e);
    res.status(500).json({ success: false, error: 'Erro ao listar locais' });
  }
});

app.post('/api/locais', async (req, res) => {
  const { nome } = req.body;
  if (!nome?.trim()) return res.status(400).json({ success: false, error: 'Nome é obrigatório' });
  try {
    const [result] = await pool.query('INSERT INTO locais (nome) VALUES (?)', [nome.trim()]);
    const [rows] = await pool.query('SELECT id, nome, ativo FROM locais WHERE id = ?', [result.insertId]);
    res.json({ success: true, local: rows[0], message: 'Local criado com sucesso' });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(400).json({ success: false, error: 'Local já cadastrado' });
    console.error('Erro ao criar local:', e);
    res.status(500).json({ success: false, error: 'Erro ao criar local' });
  }
});

app.put('/api/locais/:id', async (req, res) => {
  const { id } = req.params;
  const { nome, ativo } = req.body;
  if (!nome?.trim()) return res.status(400).json({ success: false, error: 'Nome é obrigatório' });
  try {
    await pool.query('UPDATE locais SET nome = ?, ativo = ? WHERE id = ?', [nome.trim(), ativo !== undefined ? ativo : 1, id]);
    const [rows] = await pool.query('SELECT id, nome, ativo FROM locais WHERE id = ?', [id]);
    res.json({ success: true, local: rows[0], message: 'Local atualizado com sucesso' });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(400).json({ success: false, error: 'Local já cadastrado' });
    console.error('Erro ao atualizar local:', e);
    res.status(500).json({ success: false, error: 'Erro ao atualizar local' });
  }
});

app.delete('/api/locais/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('UPDATE locais SET ativo = 0 WHERE id = ?', [id]);
    res.json({ success: true, message: 'Local desativado com sucesso' });
  } catch (e) {
    console.error('Erro ao desativar local:', e);
    res.status(500).json({ success: false, error: 'Erro ao desativar local' });
  }
});

// Rota de health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'API funcionando corretamente' });
});

// ── Empresas Config ────────────────────────────────────────────────────────

// GET /api/empresas-config — lista todas (omite senha)
app.get('/api/empresas-config', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT ec.id, ec.nome, ec.email, ec.chave, ec.ativo, ec.empresa_id,
              ec.provedor, ec.criado_em, e.nome AS empresa_nome
       FROM empresas_config ec
       LEFT JOIN empresas e ON e.id = ec.empresa_id
       ORDER BY ec.nome ASC`
    );
    res.json({ success: true, empresas: rows });
  } catch (e) {
    console.error('Erro ao listar empresas:', e);
    res.status(500).json({ success: false, error: 'Erro ao listar empresas' });
  }
});

// GET /api/empresas-config/tokens — obtém tokens para todas as empresas ativas
// ?force=1 ignora o cache em memória e faz um novo StartSession por empresa.
app.get('/api/empresas-config/tokens', async (req, res) => {
  try {
    const force = req.query.force === '1' || req.query.force === 'true';
    const tokens = await pontoApi.getCompanyTokens({ force });
    res.json({ success: true, tokens });
  } catch (e) {
    console.error('Erro ao obter tokens:', e);
    res.status(500).json({ success: false, error: 'Erro ao obter tokens das empresas' });
  }
});

// POST /api/empresas-config — cria nova empresa
app.post('/api/empresas-config', async (req, res) => {
  const { nome, email, senha, chave, empresa_id } = req.body;
  if (!nome || !email || !senha || !chave) {
    return res.status(400).json({ success: false, error: 'Nome, email, senha e chave são obrigatórios' });
  }
  try {
    const [result] = await pool.query(
      'INSERT INTO empresas_config (nome, email, senha, chave, empresa_id) VALUES (?, ?, ?, ?, ?)',
      [nome, email, senha, chave, empresa_id || null]
    );
    const [rows] = await pool.query(
      `SELECT ec.id, ec.nome, ec.email, ec.chave, ec.ativo, ec.empresa_id,
              ec.provedor, ec.criado_em, e.nome AS empresa_nome
       FROM empresas_config ec
       LEFT JOIN empresas e ON e.id = ec.empresa_id
       WHERE ec.id = ?`,
      [result.insertId]
    );
    res.json({ success: true, empresa: rows[0], message: 'Empresa criada com sucesso' });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, error: 'Chave da empresa já cadastrada' });
    }
    console.error('Erro ao criar empresa:', e);
    res.status(500).json({ success: false, error: 'Erro ao criar empresa' });
  }
});

// PUT /api/empresas-config/:id — atualiza empresa (senha vazia = não altera)
app.put('/api/empresas-config/:id', async (req, res) => {
  const { id } = req.params;
  const { nome, email, senha, chave, ativo, empresa_id } = req.body;
  if (!nome || !email || !chave) {
    return res.status(400).json({ success: false, error: 'Nome, email e chave são obrigatórios' });
  }
  try {
    if (senha && senha.trim()) {
      await pool.query(
        'UPDATE empresas_config SET nome=?, email=?, senha=?, chave=?, ativo=?, empresa_id=? WHERE id=?',
        [nome, email, senha, chave, ativo !== undefined ? ativo : 1, empresa_id || null, id]
      );
    } else {
      await pool.query(
        'UPDATE empresas_config SET nome=?, email=?, chave=?, ativo=?, empresa_id=? WHERE id=?',
        [nome, email, chave, ativo !== undefined ? ativo : 1, empresa_id || null, id]
      );
    }
    const [rows] = await pool.query(
      `SELECT ec.id, ec.nome, ec.email, ec.chave, ec.ativo, ec.empresa_id,
              ec.provedor, ec.criado_em, e.nome AS empresa_nome
       FROM empresas_config ec
       LEFT JOIN empresas e ON e.id = ec.empresa_id
       WHERE ec.id=?`,
      [id]
    );
    res.json({ success: true, empresa: rows[0], message: 'Empresa atualizada com sucesso' });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, error: 'Chave da empresa já cadastrada' });
    }
    console.error('Erro ao atualizar empresa:', e);
    res.status(500).json({ success: false, error: 'Erro ao atualizar empresa' });
  }
});

// DELETE /api/empresas-config/:id — soft-delete (ativo = 0)
app.delete('/api/empresas-config/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('UPDATE empresas_config SET ativo = 0 WHERE id = ?', [id]);
    res.json({ success: true, message: 'Empresa desativada com sucesso' });
  } catch (e) {
    console.error('Erro ao desativar empresa:', e);
    res.status(500).json({ success: false, error: 'Erro ao desativar empresa' });
  }
});

// ── Sincronização de funcionários e relógios (Fase 2) ──────────────────────

// POST /api/sincronizacao/executar — carga inicial / sincronização de cadastro
// Body opcional: { empresaConfigIds: number[], recursos: ['funcionarios','relogios'],
//                  incluirNovos: boolean, atualizarStatus: boolean, usuario: string }
app.post('/api/sincronizacao/executar', async (req, res) => {
  const {
    empresaConfigIds,
    recursos,
    incluirNovos,
    atualizarStatus,
    usuario,
  } = req.body || {};

  if (empresaConfigIds !== undefined && !Array.isArray(empresaConfigIds)) {
    return res.status(400).json({ success: false, error: 'empresaConfigIds deve ser um array' });
  }
  if (recursos !== undefined && !Array.isArray(recursos)) {
    return res.status(400).json({ success: false, error: 'recursos deve ser um array' });
  }

  try {
    const resultado = await pontoSync.runSync({
      companyIds: empresaConfigIds,
      recursos,
      incluirNovos: incluirNovos !== false,
      atualizarStatus: atualizarStatus === true,
      usuario: usuario || null,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro na sincronização de cadastro:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao sincronizar cadastro' });
  }
});

// GET /api/sincronizacao/historico — últimas execuções
app.get('/api/sincronizacao/historico', async (req, res) => {
  try {
    const historico = await pontoSync.getHistorico({ limit: req.query.limit });
    res.json({ success: true, historico });
  } catch (e) {
    console.error('Erro ao consultar histórico de sincronização:', e);
    res.status(500).json({ success: false, error: 'Erro ao consultar histórico de sincronização' });
  }
});

// ── Importação de marcações de ponto (Fase 3) ──────────────────────────────

// POST /api/sincronizacao/marcacoes — carga histórica ou incremental
// Body: { empresaConfigIds?: number[], modo: 'periodo'|'incremental',
//         dataInicio?: string, dataFim?: string,
//         matriculaFuncionario?: string, numSerieRelogio?: string, usuario?: string }
app.post('/api/sincronizacao/marcacoes', async (req, res) => {
  const {
    empresaConfigIds,
    modo,
    dataInicio,
    dataFim,
    matriculaFuncionario,
    numSerieRelogio,
    usuario,
  } = req.body || {};

  if (empresaConfigIds !== undefined && !Array.isArray(empresaConfigIds)) {
    return res.status(400).json({ success: false, error: 'empresaConfigIds deve ser um array' });
  }
  if (modo !== undefined && modo !== 'periodo' && modo !== 'incremental') {
    return res.status(400).json({ success: false, error: "modo deve ser 'periodo' ou 'incremental'" });
  }
  if (modo === 'periodo' && (!dataInicio || !dataFim)) {
    return res.status(400).json({ success: false, error: 'Informe dataInicio e dataFim para importar por período' });
  }

  try {
    const resultado = await pontoSync.runMarcacoesSync({
      companyIds: empresaConfigIds,
      modo: modo || 'incremental',
      dataInicio,
      dataFim,
      matriculaFuncionario: matriculaFuncionario || null,
      numSerieRelogio: numSerieRelogio || null,
      usuario: usuario || null,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro na sincronização de marcações:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao sincronizar marcações' });
  }
});

// GET /api/sincronizacao/marcacoes/status — último id importado por empresa
app.get('/api/sincronizacao/marcacoes/status', async (req, res) => {
  try {
    const status = await pontoSync.getMarcacoesStatus();
    res.json({ success: true, status });
  } catch (e) {
    console.error('Erro ao consultar status das marcações:', e);
    res.status(500).json({ success: false, error: 'Erro ao consultar status das marcações' });
  }
});

// ── ExataWeb — empresas e funcionários (somente leitura) ───────────────────

// GET /api/sincronizacao/exata — empresas descobertas, mapeamento e resumo
app.get('/api/sincronizacao/exata', async (req, res) => {
  try {
    const resultado = await exataSync.listarEmpresasExata();
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao listar empresas da Exata:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao listar empresas da Exata' });
  }
});

// POST /api/sincronizacao/exata/empresas/sincronizar — descobre empresas
app.post('/api/sincronizacao/exata/empresas/sincronizar', async (req, res) => {
  const { usuario } = req.body || {};
  try {
    const resultado = await exataSync.sincronizarEmpresas({ usuario: usuario || null });
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao sincronizar empresas da Exata:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao sincronizar empresas da Exata' });
  }
});

// PUT /api/sincronizacao/exata/empresas/:id — mapeamento manual/ativo
app.put('/api/sincronizacao/exata/empresas/:id', async (req, res) => {
  const { id } = req.params;
  const { empresa_id, ativo } = req.body || {};
  try {
    const empresa = await exataSync.atualizarEmpresaExata(id, { empresa_id, ativo });
    res.json({ success: true, empresa });
  } catch (e) {
    console.error('Erro ao atualizar empresa da Exata:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao atualizar empresa da Exata' });
  }
});

// POST /api/sincronizacao/exata/funcionarios — importa funcionários (leitura)
app.post('/api/sincronizacao/exata/funcionarios', async (req, res) => {
  const { empresasExataIds, usuario } = req.body || {};

  if (empresasExataIds !== undefined && !Array.isArray(empresasExataIds)) {
    return res.status(400).json({ success: false, error: 'empresasExataIds deve ser um array' });
  }

  try {
    const resultado = await exataSync.sincronizarFuncionarios({
      empresasExataIds,
      usuario: usuario || null,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao sincronizar funcionários da Exata:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao sincronizar funcionários da Exata' });
  }
});

// GET /api/sincronizacao/exata/funcionarios/cobertura — cobertura do cadastro local
// Query: empresasExataIds (CSV), situacao, busca, pagina, porPagina, formato=json|csv
app.get('/api/sincronizacao/exata/funcionarios/cobertura', async (req, res) => {
  try {
    const ids = parseQueryList(req.query.empresasExataIds)
      ?.map(Number)
      .filter(Number.isFinite);
    const formato = String(req.query.formato || '').toLowerCase();
    const resultado = await exataSync.relatorioCoberturaFuncionarios({
      empresasExataIds: ids,
      situacao: req.query.situacao,
      busca: req.query.busca,
      comPontoDias: req.query.comPontoDias,
      pagina: req.query.pagina,
      porPagina: req.query.porPagina,
      semPaginacao: formato === 'csv',
    });

    if (formato === 'csv') {
      const csv = exataSync.gerarCsvCoberturaFuncionarios(resultado);
      const nome = 'cobertura-funcionarios-exata.csv';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
      return res.send(`\uFEFF${csv}`);
    }

    res.json(resultado);
  } catch (e) {
    console.error('Erro ao gerar a cobertura de funcionários da Exata:', e);
    res.status(500).json({
      success: false,
      error: e.message || 'Erro ao gerar a cobertura de funcionários da Exata',
    });
  }
});

// ── ExataWeb — marcações de ponto e baixa (Fase 3) ─────────────────────────

// POST /api/sincronizacao/exata/pontos — importa pontos por período/incremental
// Body: { empresasExataIds?: number[], modo: 'periodo'|'incremental',
//         dataInicio?: string, dataFim?: string, qtde?: number, usuario?: string }
app.post('/api/sincronizacao/exata/pontos', async (req, res) => {
  const {
    empresasExataIds,
    modo,
    dataInicio,
    dataFim,
    qtde,
    usuario,
    baixarPontos,
  } = req.body || {};

  if (empresasExataIds !== undefined && !Array.isArray(empresasExataIds)) {
    return res.status(400).json({ success: false, error: 'empresasExataIds deve ser um array' });
  }
  if (modo !== undefined && modo !== 'periodo' && modo !== 'incremental') {
    return res.status(400).json({ success: false, error: "modo deve ser 'periodo' ou 'incremental'" });
  }
  if (modo === 'periodo' && (!dataInicio || !dataFim)) {
    return res.status(400).json({ success: false, error: 'Informe dataInicio e dataFim para importar por período' });
  }
  if (baixarPontos !== undefined && typeof baixarPontos !== 'boolean') {
    return res.status(400).json({ success: false, error: 'baixarPontos deve ser booleano' });
  }

  try {
    const resultado = await exataSync.sincronizarPontos({
      empresasExataIds,
      modo: modo || 'incremental',
      dataInicio,
      dataFim,
      qtde,
      usuario: usuario || null,
      baixarPontos,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao sincronizar marcações da Exata:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao sincronizar marcações da Exata' });
  }
});

// GET /api/sincronizacao/exata/pontos/status — estado por empresa
app.get('/api/sincronizacao/exata/pontos/status', async (req, res) => {
  try {
    const resultado = await exataSync.listarPontosStatus();
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao consultar status das marcações da Exata:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao consultar status das marcações da Exata' });
  }
});

// ── ExataWeb — coexistência, validação e monitoramento (Fase 6) ────────────

// PUT /api/sincronizacao/exata/conta — ativa/desativa a conta global (rollback)
// Body: { ativo?: 0|1, espelhar_funcionarios?: 0|1, usuario? }
app.put('/api/sincronizacao/exata/conta', async (req, res) => {
  const { ativo, espelhar_funcionarios, usuario } = req.body || {};
  if (ativo === undefined && espelhar_funcionarios === undefined) {
    return res.status(400).json({
      success: false,
      error: 'Informe ativo e/ou espelhar_funcionarios',
    });
  }

  try {
    const conta = await exataSync.atualizarContaExata({
      ativo,
      espelhar_funcionarios,
      usuario: usuario || null,
    });
    res.json({ success: true, conta });
  } catch (e) {
    console.error('Erro ao atualizar a conta Exata:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao atualizar a conta Exata' });
  }
});

// GET /api/sincronizacao/exata/validacao — contagens por empresa/dia
// Query: dataInicio, dataFim, empresasExataIds (CSV), formato=json|csv
app.get('/api/sincronizacao/exata/validacao', async (req, res) => {
  try {
    const ids = parseQueryList(req.query.empresasExataIds)
      ?.map(Number)
      .filter(Number.isFinite);
    const resultado = await exataSync.relatorioValidacao({
      dataInicio: req.query.dataInicio,
      dataFim: req.query.dataFim,
      empresasExataIds: ids,
    });

    if (String(req.query.formato || '').toLowerCase() === 'csv') {
      const csv = exataSync.gerarCsvValidacao(resultado);
      const nome = `validacao-exata-${resultado.dataInicio}-a-${resultado.dataFim}.csv`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
      return res.send(`\uFEFF${csv}`);
    }

    res.json(resultado);
  } catch (e) {
    console.error('Erro ao gerar a validação da Exata:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao gerar a validação da Exata' });
  }
});

// GET /api/sincronizacao/exata/monitoramento — saúde, baixas, duplicidades e execuções
app.get('/api/sincronizacao/exata/monitoramento', async (req, res) => {
  try {
    const resultado = await exataSync.monitoramentoExata({ limite: req.query.limite });
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao carregar o monitoramento da Exata:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao carregar o monitoramento da Exata' });
  }
});

// ── ExataWeb — status de funcionários (Fase 4, somente leitura) ────────────

// POST /api/sincronizacao/exata/status — importa o catálogo de status
app.post('/api/sincronizacao/exata/status', async (req, res) => {
  const { empresasExataIds, usuario } = req.body || {};
  if (empresasExataIds !== undefined && !Array.isArray(empresasExataIds)) {
    return res.status(400).json({ success: false, error: 'empresasExataIds deve ser um array' });
  }

  try {
    const resultado = await exataSync.sincronizarStatusFuncionarios({
      empresasExataIds,
      usuario: usuario || null,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao sincronizar status de funcionários da Exata:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao sincronizar status de funcionários da Exata' });
  }
});

// GET /api/sincronizacao/exata/status — catálogo importado e mapeamentos
app.get('/api/sincronizacao/exata/status', async (req, res) => {
  try {
    const resultado = await exataSync.listarStatusFuncionarios();
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao listar status de funcionários da Exata:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao listar status de funcionários da Exata' });
  }
});

// PUT /api/sincronizacao/exata/status/:id — ajuste manual do evento local
app.put('/api/sincronizacao/exata/status/:id', async (req, res) => {
  const { id } = req.params;
  const { evento_local } = req.body || {};
  try {
    const status = await exataSync.atualizarStatusExata(id, { evento_local });
    res.json({ success: true, status });
  } catch (e) {
    console.error('Erro ao atualizar status da Exata:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao atualizar status da Exata' });
  }
});

// ── Vínculos funcionário-relógio (Fase 4) ──────────────────────────────────

// POST /api/sincronizacao/vinculos/preview — prévia das alterações
// Body: { matriculas: string[], numSeries: string[],
//         acao: 'vincular'|'desvincular', empresaConfigIds?: number[] }
app.post('/api/sincronizacao/vinculos/preview', async (req, res) => {
  const { matriculas, numSeries, acao, empresaConfigIds } = req.body || {};

  if (!Array.isArray(matriculas) || matriculas.length === 0) {
    return res.status(400).json({ success: false, error: 'matriculas deve ser um array não vazio' });
  }
  if (!Array.isArray(numSeries) || numSeries.length === 0) {
    return res.status(400).json({ success: false, error: 'numSeries deve ser um array não vazio' });
  }
  if (acao !== 'vincular' && acao !== 'desvincular') {
    return res.status(400).json({ success: false, error: "acao deve ser 'vincular' ou 'desvincular'" });
  }
  if (empresaConfigIds !== undefined && !Array.isArray(empresaConfigIds)) {
    return res.status(400).json({ success: false, error: 'empresaConfigIds deve ser um array' });
  }

  try {
    const resultado = await pontoVinculos.previewVinculos({
      matriculas,
      numSeries,
      acao,
      companyIds: empresaConfigIds,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro na prévia de vínculos:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao gerar prévia de vínculos' });
  }
});

// POST /api/sincronizacao/vinculos/aplicar — executa a vinculação/desvinculação
// Body: { matriculas: string[], numSeries: string[], acao: 'vincular'|'desvincular',
//         empresaConfigIds?: number[], usuario?: string }
app.post('/api/sincronizacao/vinculos/aplicar', async (req, res) => {
  const { matriculas, numSeries, acao, empresaConfigIds, usuario } = req.body || {};

  if (!Array.isArray(matriculas) || matriculas.length === 0) {
    return res.status(400).json({ success: false, error: 'matriculas deve ser um array não vazio' });
  }
  if (!Array.isArray(numSeries) || numSeries.length === 0) {
    return res.status(400).json({ success: false, error: 'numSeries deve ser um array não vazio' });
  }
  if (acao !== 'vincular' && acao !== 'desvincular') {
    return res.status(400).json({ success: false, error: "acao deve ser 'vincular' ou 'desvincular'" });
  }
  if (empresaConfigIds !== undefined && !Array.isArray(empresaConfigIds)) {
    return res.status(400).json({ success: false, error: 'empresaConfigIds deve ser um array' });
  }

  try {
    const resultado = await pontoVinculos.aplicarVinculos({
      matriculas,
      numSeries,
      acao,
      companyIds: empresaConfigIds,
      usuario: usuario || null,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao aplicar vínculos:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao aplicar vínculos' });
  }
});

// POST /api/sincronizacao/vinculos/sincronizar — importa os vínculos da API
// Body: { empresaConfigIds?: number[], matriculas?: string[], usuario?: string }
app.post('/api/sincronizacao/vinculos/sincronizar', async (req, res) => {
  const { empresaConfigIds, matriculas, usuario } = req.body || {};

  if (empresaConfigIds !== undefined && !Array.isArray(empresaConfigIds)) {
    return res.status(400).json({ success: false, error: 'empresaConfigIds deve ser um array' });
  }
  if (matriculas !== undefined && !Array.isArray(matriculas)) {
    return res.status(400).json({ success: false, error: 'matriculas deve ser um array' });
  }

  try {
    const resultado = await pontoVinculos.runVinculosSync({
      companyIds: empresaConfigIds,
      matriculas,
      usuario: usuario || null,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao sincronizar vínculos:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao sincronizar vínculos' });
  }
});

// GET /api/sincronizacao/vinculos/status — resumo local por empresa
app.get('/api/sincronizacao/vinculos/status', async (req, res) => {
  try {
    const status = await pontoVinculos.getVinculosStatus();
    res.json({ success: true, status });
  } catch (e) {
    console.error('Erro ao consultar status dos vínculos:', e);
    res.status(500).json({ success: false, error: 'Erro ao consultar status dos vínculos' });
  }
});

// GET /api/sincronizacao/vinculos/opcoes — funcionários e relógios locais
app.get('/api/sincronizacao/vinculos/opcoes', async (req, res) => {
  try {
    const opcoes = await pontoVinculos.getOpcoes();
    res.json({ success: true, ...opcoes });
  } catch (e) {
    console.error('Erro ao carregar opções de vínculos:', e);
    res.status(500).json({ success: false, error: 'Erro ao carregar opções de vínculos' });
  }
});

// ── AFD — Portaria 671/MTP (Fase 5) ────────────────────────────────────────

// GET /api/afd/operacoes — operações de AFD disponíveis
app.get('/api/afd/operacoes', (req, res) => {
  res.json({ success: true, operacoes: pontoAfd.listarOperacoes() });
});

// GET /api/afd/geracoes — histórico de arquivos gerados
app.get('/api/afd/geracoes', async (req, res) => {
  try {
    const geracoes = await pontoAfd.listarGeracoes({ limit: req.query.limit });
    res.json({ success: true, geracoes });
  } catch (e) {
    console.error('Erro ao listar gerações de AFD:', e);
    res.status(500).json({ success: false, error: 'Erro ao listar gerações de AFD' });
  }
});

// POST /api/afd/gerar — gera o AFD de uma ou mais empresas
// Body: { empresaConfigIds?: number[], operacao: 'GeraAFD'|'GeraAFDUnico'|
//         'GeraAFDmodeloREPP'|'GeraAFDmodeloREPA'|'GeraAFDDataRecepcao',
//         dataInicial, dataFim, numeroSerie?, numeroRelogioCabecalho?, usuario? }
app.post('/api/afd/gerar', async (req, res) => {
  const {
    empresaConfigIds,
    operacao,
    dataInicial,
    dataFim,
    numeroSerie,
    numeroRelogioCabecalho,
    usuario,
  } = req.body || {};

  if (empresaConfigIds !== undefined && !Array.isArray(empresaConfigIds)) {
    return res.status(400).json({ success: false, error: 'empresaConfigIds deve ser um array' });
  }

  try {
    const resultado = await pontoAfd.gerarAfd({
      empresaConfigIds,
      operacao,
      dataInicial,
      dataFim,
      numeroSerie,
      numeroRelogioCabecalho,
      usuario: usuario || null,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao gerar AFD:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao gerar AFD' });
  }
});

// GET /api/afd/geracoes/:id/download — baixa o arquivo .txt gerado
app.get('/api/afd/geracoes/:id/download', async (req, res) => {
  try {
    const arquivo = await pontoAfd.obterArquivo(req.params.id);
    if (!arquivo) {
      return res.status(404).json({ success: false, error: 'Arquivo AFD não encontrado' });
    }

    const nome = String(arquivo.nome_arquivo || `afd-${arquivo.id}.txt`)
      .replace(/[\\/:*?"<>|]/g, '-');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
    res.send(Buffer.from(arquivo.conteudo, 'utf8'));
  } catch (e) {
    console.error('Erro ao baixar AFD:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao baixar AFD' });
  }
});

// ── Relatórios consolidados multiempresa (Fase 5) ──────────────────────────

function parseQueryList(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) {
    return value.flatMap((item) => String(item).split(',')).map((item) => item.trim()).filter(Boolean);
  }
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

function filtrosConsolidado(req) {
  const source = req.method === 'GET' ? req.query : req.body || {};
  return {
    dataInicio: source.dataInicio,
    dataFim: source.dataFim,
    empresaIds: parseQueryList(source.empresaIds),
    empresaConfigIds: parseQueryList(source.empresaConfigIds),
    matriculas: parseQueryList(source.matriculas),
    numSeries: parseQueryList(source.numSeries),
    locais: parseQueryList(source.locais),
    provedores: parseQueryList(source.provedores || source.provedor),
    empresasSistema: parseQueryList(source.empresasSistema || source.empresasistema),
    busca: source.busca || '',
    tipoRegistro: source.tipoRegistro,
  };
}

// GET /api/relatorios/consolidado/opcoes — filtros disponíveis
app.get('/api/relatorios/consolidado/opcoes', async (req, res) => {
  try {
    const opcoes = await relatoriosConsolidados.carregarOpcoes();
    res.json({ success: true, ...opcoes });
  } catch (e) {
    console.error('Erro ao carregar opções do relatório consolidado:', e);
    res.status(500).json({ success: false, error: 'Erro ao carregar opções do relatório' });
  }
});

// GET /api/relatorios/consolidado — consulta consolidada em JSON
app.get('/api/relatorios/consolidado', async (req, res) => {
  try {
    const resultado = await relatoriosConsolidados.consultar(filtrosConsolidado(req));
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao consultar relatório consolidado:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao consultar relatório' });
  }
});

// GET /api/relatorios/consolidado/exportar?formato=csv|xls|pdf
app.get('/api/relatorios/consolidado/exportar', async (req, res) => {
  try {
    const formato = req.query.formato || 'csv';
    const arquivo = await relatoriosConsolidados.exportar(filtrosConsolidado(req), formato);
    res.setHeader('Content-Type', arquivo.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${arquivo.nome}"`);
    res.send(arquivo.buffer);
  } catch (e) {
    console.error('Erro ao exportar relatório consolidado:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao exportar relatório' });
  }
});

// ── Webhooks (Fase 5) ──────────────────────────────────────────────────────

function baseUrlWebhook(req) {
  const configurada = String(process.env.PUBLIC_BASE_URL || '').trim();
  if (configurada) return configurada.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

/**
 * Base HTTPS usada para registrar a URL de callback na API externa.
 * Prioriza PUBLIC_BASE_URL; se ausente, tenta aproveitar o host HTTPS da URL
 * provisória informada pelo usuário (ex.: túnel ngrok).
 */
function callbackBaseParaWebhook(req, webhookUri) {
  const configurada = String(process.env.PUBLIC_BASE_URL || '').trim();
  if (configurada) return configurada.replace(/\/+$/, '');

  try {
    const url = new URL(String(webhookUri || ''));
    if (url.protocol === 'https:') return url.origin;
  } catch {
    // segue para o host da requisição
  }

  const base = baseUrlWebhook(req);
  return /^https:\/\//i.test(base) ? base : null;
}

function assinaturaComCallback(req, assinatura) {
  const base = baseUrlWebhook(req);
  const registrada = String(assinatura.webhook_uri || '');
  const callback = registrada.includes('/api/webhooks/ponto/')
    ? registrada
    : `${base}/api/webhooks/ponto/${assinatura.secret}`;
  return {
    ...assinatura,
    secret_mascarado: assinatura.secret
      ? `${String(assinatura.secret).slice(0, 4)}…${String(assinatura.secret).slice(-4)}`
      : '',
    callback_url: callback,
  };
}

// GET /api/webhooks — assinaturas locais
app.get('/api/webhooks', async (req, res) => {
  try {
    const empresaConfigIds = parseQueryList(req.query.empresaConfigIds);
    const assinaturas = await pontoWebhooks.listarAssinaturas({
      empresaConfigIds: empresaConfigIds ? empresaConfigIds.map(Number) : undefined,
    });
    res.json({
      success: true,
      assinaturas: assinaturas.map((item) => assinaturaComCallback(req, item)),
    });
  } catch (e) {
    console.error('Erro ao listar webhooks:', e);
    res.status(500).json({ success: false, error: 'Erro ao listar webhooks' });
  }
});

// POST /api/webhooks/sincronizar — importa as assinaturas da API externa
app.post('/api/webhooks/sincronizar', async (req, res) => {
  const { empresaConfigIds, usuario } = req.body || {};
  if (empresaConfigIds !== undefined && !Array.isArray(empresaConfigIds)) {
    return res.status(400).json({ success: false, error: 'empresaConfigIds deve ser um array' });
  }

  try {
    const resultado = await pontoWebhooks.sincronizarAssinaturas({
      empresaConfigIds,
      usuario: usuario || null,
    });
    res.json(resultado);
  } catch (e) {
    console.error('Erro ao sincronizar webhooks:', e);
    res.status(500).json({ success: false, error: e.message || 'Erro ao sincronizar webhooks' });
  }
});

// POST /api/webhooks — cria uma assinatura na API externa
// Body: { empresaConfigId, webhookType, webhookUri, usuario? }
app.post('/api/webhooks', async (req, res) => {
  const { empresaConfigId, webhookType, usuario } = req.body || {};
  const webhookUri =
    String(req.body?.webhookUri || '').trim() ||
    `${baseUrlWebhook(req)}/api/webhooks/ponto`;

  try {
    const assinatura = await pontoWebhooks.criarAssinatura({
      empresaConfigId,
      webhookType,
      webhookUri,
      callbackBaseUrl: callbackBaseParaWebhook(req, webhookUri),
      usuario: usuario || null,
    });
    res.json({ success: true, assinatura: assinaturaComCallback(req, assinatura) });
  } catch (e) {
    console.error('Erro ao criar webhook:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao criar webhook' });
  }
});

// POST /api/webhooks/consultar — consulta uma assinatura pelo secret na API
app.post('/api/webhooks/consultar', async (req, res) => {
  const { empresaConfigId, secret } = req.body || {};
  try {
    const assinatura = await pontoWebhooks.consultarPorSecret({ empresaConfigId, secret });
    res.json({ success: true, assinatura });
  } catch (e) {
    console.error('Erro ao consultar webhook por secret:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao consultar webhook' });
  }
});

// PUT /api/webhooks/:id — atualiza a URL de callback
app.put('/api/webhooks/:id', async (req, res) => {
  const { webhookUri, usuario } = req.body || {};
  try {
    const assinatura = await pontoWebhooks.atualizarUri({
      id: req.params.id,
      webhookUri,
      usuario: usuario || null,
    });
    res.json({ success: true, assinatura: assinaturaComCallback(req, assinatura) });
  } catch (e) {
    console.error('Erro ao atualizar webhook:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao atualizar webhook' });
  }
});

// DELETE /api/webhooks/:id — desativa a assinatura localmente
app.delete('/api/webhooks/:id', async (req, res) => {
  try {
    const assinatura = await pontoWebhooks.desativarAssinatura({
      id: req.params.id,
      usuario: req.body?.usuario || null,
    });
    res.json({ success: true, assinatura: assinaturaComCallback(req, assinatura) });
  } catch (e) {
    console.error('Erro ao desativar webhook:', e);
    res.status(400).json({ success: false, error: e.message || 'Erro ao desativar webhook' });
  }
});

// GET /api/webhooks/eventos — eventos recebidos
app.get('/api/webhooks/eventos', async (req, res) => {
  try {
    const empresaConfigIds = parseQueryList(req.query.empresaConfigIds);
    const eventos = await pontoWebhooks.listarEventos({
      limit: req.query.limit,
      empresaConfigIds: empresaConfigIds ? empresaConfigIds.map(Number) : undefined,
      secret: req.query.secret,
    });
    res.json({ success: true, eventos });
  } catch (e) {
    console.error('Erro ao listar eventos de webhook:', e);
    res.status(500).json({ success: false, error: 'Erro ao listar eventos de webhook' });
  }
});

// POST /api/webhooks/ponto/:secret — callback público da API externa
app.post('/api/webhooks/ponto/:secret', async (req, res) => {
  try {
    const evento = await pontoWebhooks.registrarEvento({
      secret: req.params.secret,
      payload: req.body,
      headers: req.headers,
      origemIp: req.ip || req.socket?.remoteAddress || null,
    });
    res.json({ success: true, evento });
  } catch (e) {
    console.warn('[Webhooks] Callback recusado:', e.message);
    res.status(e.statusCode || 400).json({ success: false, error: e.message });
  }
});

// POST /api/webhooks/ponto — alternativa sem secret na URL
// Secret em `x-webhook-secret`, `?secret=` ou no corpo (`secret`).
app.post('/api/webhooks/ponto', async (req, res) => {
  const secret = req.headers['x-webhook-secret'] || req.query.secret || req.body?.secret;
  try {
    const evento = await pontoWebhooks.registrarEvento({
      secret,
      payload: req.body,
      headers: req.headers,
      origemIp: req.ip || req.socket?.remoteAddress || null,
    });
    res.json({ success: true, evento });
  } catch (e) {
    console.warn('[Webhooks] Callback recusado:', e.message);
    res.status(e.statusCode || 400).json({ success: false, error: e.message });
  }
});

// Helper: obtém tokens ativos da API Ponto Certificado para todas as empresas.
// Usa o cache do gerenciador; force=true renova todos.
async function getActiveTokens({ force = false } = {}) {
  return pontoApi.getActiveTokens({ force });
}

// Endpoint de análise de vínculos relógio x funcionário
app.post('/api/relogios/analise-vinculo', async (req, res) => {
  try {
    const { relogios } = req.body;
    if (!Array.isArray(relogios) || relogios.length === 0) {
      return res.status(400).json({ success: false, error: 'Lista de relógios inválida' });
    }

    let relogiosAtualizados = 0;
    let vinculosAtivados = 0;
    let vinculosInativados = 0;

    for (const relogio of relogios) {
      const { num_serie, descricao, status, data_criacao, matriculas } = relogio;
      if (!num_serie || !descricao) continue;

      // Upsert do relógio
      await pool.query(
        `INSERT INTO relogios (num_serie, descricao, status, data_criacao)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE descricao = VALUES(descricao), status = VALUES(status), data_criacao = VALUES(data_criacao)`,
        [num_serie, descricao, status ?? 1, data_criacao ?? null]
      );
      relogiosAtualizados++;

      // Obter o id do relógio
      const [rows] = await pool.query('SELECT id FROM relogios WHERE num_serie = ?', [num_serie]);
      if (rows.length === 0) continue;
      const relogioId = rows[0].id;

      const matriculasArr = Array.isArray(matriculas) ? matriculas : [];

      // Ativar/inserir vínculos das matrículas enviadas
      for (const matricula of matriculasArr) {
        await pool.query(
          `INSERT INTO relogio_funcionario (relogio_id, matricula, status)
           VALUES (?, ?, 1)
           ON DUPLICATE KEY UPDATE status = 1`,
          [relogioId, matricula]
        );
        vinculosAtivados++;
      }

      // Inativar matrículas que não estão na lista (exceto as excluídas status=-1)
      if (matriculasArr.length > 0) {
        const [result] = await pool.query(
          `UPDATE relogio_funcionario
           SET status = 0
           WHERE relogio_id = ? AND matricula NOT IN (?) AND status != -1`,
          [relogioId, matriculasArr]
        );
        vinculosInativados += result.affectedRows || 0;
      } else {
        // Se a lista veio vazia, inativar todos (exceto excluídos)
        const [result] = await pool.query(
          `UPDATE relogio_funcionario
           SET status = 0
           WHERE relogio_id = ? AND status != -1`,
          [relogioId]
        );
        vinculosInativados += result.affectedRows || 0;
      }
    }

    res.json({
      success: true,
      relogios_atualizados: relogiosAtualizados,
      vinculos_ativados: vinculosAtivados,
      vinculos_inativados: vinculosInativados
    });
  } catch (error) {
    console.error('Erro em /api/relogios/analise-vinculo:', error);
    res.status(500).json({ success: false, error: 'Erro ao processar análise de vínculos' });
  }
});

// Endpoint para buscar contagem de funcionários vinculados por relógio
app.get('/api/relogios/funcionarios-count', async (req, res) => {
  try {
    const numSeriesParam = req.query.num_series;
    const numSeries = numSeriesParam ? numSeriesParam.split(',') : null;

    let query;
    let params = [];

    if (numSeries && numSeries.length > 0) {
      query = `
        SELECT r.num_serie, COUNT(rf.id) as total
        FROM relogios r
        LEFT JOIN relogio_funcionario rf ON r.id = rf.relogio_id AND rf.status = 1
        WHERE r.num_serie IN (?)
        GROUP BY r.num_serie
      `;
      params = [numSeries];
    } else {
      query = `
        SELECT r.num_serie, COUNT(rf.id) as total
        FROM relogios r
        LEFT JOIN relogio_funcionario rf ON r.id = rf.relogio_id AND rf.status = 1
        GROUP BY r.num_serie
      `;
    }

    const [rows] = await pool.query(query, params);

    const counts = {};
    for (const row of rows) {
      counts[row.num_serie] = row.total;
    }

    res.json({ success: true, counts });
  } catch (error) {
    console.error('Erro em /api/relogios/funcionarios-count:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar contagem de funcionários' });
  }
});

const CONCURRENCY_BATCH = 10;

app.post('/api/relogios/por-matricula/batch', async (req, res) => {
  try {
    let { matriculas } = req.body;
    if (!Array.isArray(matriculas) || matriculas.length === 0) {
      return res.status(400).json({ success: false, error: 'matriculas (array) é obrigatório' });
    }

    let tokens = req.body.tokens || [];
    if (!Array.isArray(tokens) || tokens.length === 0) {
      tokens = await getActiveTokens();
    }
    if (tokens.length === 0) {
      return res.json({ success: false, erro: 'Nenhum token disponível' });
    }

    const resultados = {};

    for (let i = 0; i < matriculas.length; i += CONCURRENCY_BATCH) {
      const chunk = matriculas.slice(i, i + CONCURRENCY_BATCH);
      const chunkResults = await Promise.all(chunk.map(async matricula => {
        const tokenResults = await Promise.all(tokens.map(async token => {
          try {
            const r = await fetch(`${getBaseUrl()}/Api.svc/RetornaRelogiosPorMatricula`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ matricula, tokenAcesso: token })
            });
            if (!r.ok) return [];
            const data = await r.json();
            return (data.d || []).map(d => ({
              NumSerieRelogio: d.NumSerieRelogio,
              Status: d.Status
            }));
          } catch {
            return [];
          }
        }));

        const seen = new Set();
        const unique = [];
        for (const arr of tokenResults) {
          for (const item of arr) {
            const ns = item.NumSerieRelogio;
            if (!ns || seen.has(ns)) continue;
            seen.add(ns);
            unique.push(item);
          }
        }
        return { matricula, relogios: unique };
      }));

      for (const { matricula, relogios } of chunkResults) {
        resultados[matricula] = relogios;
      }
    }

    res.json({ success: true, resultados });
  } catch (error) {
    console.error('Erro em batch RetornaRelogiosPorMatricula:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar relógios por matrícula em lote' });
  }
});

// Endpoint para ativar/desativar um relógio
app.post('/api/relogios/toggle-ativo', async (req, res) => {
  try {
    const { num_serie, ativo } = req.body;
    if (!num_serie) {
      return res.status(400).json({ success: false, error: 'num_serie é obrigatório' });
    }

    await pool.query(
      `INSERT INTO relogios (num_serie, descricao, ativo) VALUES (?, '', ?)
       ON DUPLICATE KEY UPDATE ativo = VALUES(ativo)`,
      [num_serie, ativo ? 1 : 0]
    );

    res.json({ success: true, message: ativo ? 'Relógio ativado' : 'Relógio desativado' });
  } catch (error) {
    console.error('Erro em /api/relogios/toggle-ativo:', error);
    res.status(500).json({ success: false, error: 'Erro ao alterar status do relógio' });
  }
});

// Endpoint para ativar/desativar múltiplos relógios em lote
app.post('/api/relogios/toggle-ativo-bulk', async (req, res) => {
  try {
    const { num_series, ativo } = req.body;
    if (!Array.isArray(num_series) || num_series.length === 0) {
      return res.status(400).json({ success: false, error: 'num_series deve ser um array não vazio' });
    }

    const valor = ativo ? 1 : 0;
    await pool.query(
      'UPDATE relogios SET ativo = ? WHERE num_serie IN (?)',
      [valor, num_series]
    );

    // Upsert para relógios que ainda não existem na tabela local
    for (const ns of num_series) {
      await pool.query(
        `INSERT INTO relogios (num_serie, descricao, ativo) VALUES (?, '', ?)
         ON DUPLICATE KEY UPDATE ativo = VALUES(ativo)`,
        [ns, valor]
      );
    }

    res.json({ success: true, atualizados: num_series.length, message: ativo ? 'Relógios ativados' : 'Relógios desativados' });
  } catch (error) {
    console.error('Erro em /api/relogios/toggle-ativo-bulk:', error);
    res.status(500).json({ success: false, error: 'Erro ao alterar status dos relógios' });
  }
});

// Endpoint para buscar status local dos relógios (ativo)
app.get('/api/relogios/local-status', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT num_serie, ativo FROM relogios');

    const statusMap = {};
    for (const row of rows) {
      statusMap[row.num_serie] = row.ativo === 1;
    }

    res.json({ success: true, status: statusMap });
  } catch (error) {
    console.error('Erro em /api/relogios/local-status:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar status dos relógios' });
  }
});

// Endpoint para listar funcionários vinculados a um relógio específico
app.get('/api/relogios/:numSerie/funcionarios', async (req, res) => {
  try {
    const { numSerie } = req.params;
    if (!numSerie) {
      return res.status(400).json({ success: false, error: 'numSerie é obrigatório' });
    }

    const [rows] = await pool.query(
      `SELECT q.matricula, q.nome, q.cargo,
              e.nome AS empresa, l.nome AS local
       FROM relogios r
       INNER JOIN relogio_funcionario rf ON r.id = rf.relogio_id AND rf.status = 1
       INNER JOIN qrcod_2023 q ON rf.matricula = q.matricula
       LEFT JOIN empresas e ON q.empresa_id = e.id
       LEFT JOIN locais l ON q.local_id = l.id
       WHERE r.num_serie = ?
       ORDER BY q.nome ASC`,
      [numSerie]
    );

    res.json({ success: true, funcionarios: rows });
  } catch (error) {
    console.error('Erro em /api/relogios/:numSerie/funcionarios:', error);
    res.status(500).json({ success: false, error: 'Erro ao buscar funcionários do relógio' });
  }
});

app.post('/api/relogios/:numSerie/funcionarios/remover', async (req, res) => {
  try {
    const { numSerie } = req.params;
    const { matricula } = req.body;
    if (!numSerie || !matricula) {
      return res.status(400).json({ success: false, error: 'numSerie e matricula são obrigatórios' });
    }

    const [relogioRows] = await pool.query('SELECT id FROM relogios WHERE num_serie = ?', [numSerie]);
    if (relogioRows.length === 0) {
      return res.status(404).json({ success: false, error: 'Relógio não encontrado' });
    }

    const relogioId = relogioRows[0].id;
    await pool.query(
      'UPDATE relogio_funcionario SET status = 0 WHERE relogio_id = ? AND matricula = ?',
      [relogioId, matricula]
    );

    let apiOk = false;
    let apiMessage = '';
    let tokens = req.body.tokens || [];
    if (!Array.isArray(tokens) || tokens.length === 0) {
      tokens = await getActiveTokens();
    }
    if (tokens.length === 0) {
      apiMessage = 'Nenhum token disponível — a desvinculação não foi enviada ao Ponto Certificado';
    } else {
      for (const token of tokens) {
        let success = false;
        try {
          const r = await fetch(`${getBaseUrl()}/Api.svc/vinculaFuncionarioRelogio`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              lstFuncRel: [{ MatriculaFuncionario: matricula, NumSerieRelogio: numSerie, Status: false }],
              tokenAcesso: token
            })
          });
          const body = await r.json().catch(() => ({ d: null }));
          const raw = body.d;
          if (r.ok && Array.isArray(raw) && raw.length > 0) {
            success = true;
          }
        } catch (e) {
          // token inválido, tenta próximo
        }

        if (!success) {
          try {
            const r2 = await fetch(`${getBaseUrl()}/Api.svc/VinculaFuncionarioRelogioPorLista`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                vinculosFuncionarioRelogio: [{ MatriculasFuncionarios: [matricula], NumerosSerieRelogios: [numSerie], Vincular: false }],
                tokenAcesso: token
              })
            });
            const body2 = await r2.json().catch(() => ({ d: null }));
            const raw2 = body2.d;
            if (r2.ok && Array.isArray(raw2) && raw2.length > 0) {
              success = true;
            }
          } catch (e) {
            // token inválido, tenta próximo
          }
        }

        if (success) {
          apiOk = true;
          apiMessage = 'Desvinculação enviada com sucesso ao Ponto Certificado';
          break;
        }
      }
      if (!apiOk) {
        apiMessage = 'Falha ao enviar desvinculação ao Ponto Certificado';
      }
    }

    res.json({ success: true, message: 'Funcionário removido do relógio localmente', apiVinculado: apiOk, apiMessage });
  } catch (error) {
    console.error('Erro em remover funcionário do relógio:', error);
    res.status(500).json({ success: false, error: 'Erro ao remover funcionário do relógio' });
  }
});

app.post('/api/relogios/:numSerie/funcionarios/adicionar', async (req, res) => {
  try {
    const { numSerie } = req.params;
    const { matricula } = req.body;
    if (!numSerie || !matricula) {
      return res.status(400).json({ success: false, error: 'numSerie e matricula são obrigatórios' });
    }

    const [relogioRows] = await pool.query('SELECT id FROM relogios WHERE num_serie = ?', [numSerie]);
    if (relogioRows.length === 0) {
      return res.status(404).json({ success: false, error: 'Relógio não encontrado' });
    }

    const relogioId = relogioRows[0].id;
    await pool.query(
      `INSERT INTO relogio_funcionario (relogio_id, matricula, status)
       VALUES (?, ?, 1)
       ON DUPLICATE KEY UPDATE status = 1`,
      [relogioId, matricula]
    );

    let apiOk = false;
    let apiMessage = '';
    let tokens = req.body.tokens || [];
    if (!Array.isArray(tokens) || tokens.length === 0) {
      tokens = await getActiveTokens();
    }
    if (tokens.length === 0) {
      apiMessage = 'Nenhum token disponível — a vinculação não foi enviada ao Ponto Certificado';
    } else {
      for (const token of tokens) {
        let success = false;
        try {
          const r = await fetch(`${getBaseUrl()}/Api.svc/vinculaFuncionarioRelogio`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              lstFuncRel: [{ MatriculaFuncionario: matricula, NumSerieRelogio: numSerie, Status: true }],
              tokenAcesso: token
            })
          });
          const body = await r.json().catch(() => ({ d: null }));
          const raw = body.d;
          if (r.ok && Array.isArray(raw) && raw.length > 0) {
            success = true;
          }
        } catch (e) {
          // token inválido, tenta próximo
        }

        if (!success) {
          try {
            const r2 = await fetch(`${getBaseUrl()}/Api.svc/VinculaFuncionarioRelogioPorLista`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                vinculosFuncionarioRelogio: [{ MatriculasFuncionarios: [matricula], NumerosSerieRelogios: [numSerie], Vincular: true }],
                tokenAcesso: token
              })
            });
            const body2 = await r2.json().catch(() => ({ d: null }));
            const raw2 = body2.d;
            if (r2.ok && Array.isArray(raw2) && raw2.length > 0) {
              success = true;
            }
          } catch (e) {
            // token inválido, tenta próximo
          }
        }

        if (success) {
          apiOk = true;
          apiMessage = 'Vinculação enviada com sucesso ao Ponto Certificado';
          break;
        }
      }
      if (!apiOk) {
        apiMessage = 'Falha ao enviar vinculação ao Ponto Certificado';
      }
    }

    res.json({ success: true, message: 'Funcionário adicionado ao relógio localmente', apiVinculado: apiOk, apiMessage });
  } catch (error) {
    console.error('Erro em adicionar funcionário ao relógio:', error);
    res.status(500).json({ success: false, error: 'Erro ao adicionar funcionário ao relógio' });
  }
});

app.post('/api/relogios/:numSerie/funcionarios/gerenciar', async (req, res) => {
  try {
    const { numSerie } = req.params;
    const { matriculas } = req.body;
    if (!numSerie || !Array.isArray(matriculas)) {
      return res.status(400).json({ success: false, error: 'numSerie e matriculas (array) são obrigatórios' });
    }

    const [relogioRows] = await pool.query('SELECT id FROM relogios WHERE num_serie = ?', [numSerie]);
    if (relogioRows.length === 0) {
      return res.status(404).json({ success: false, error: 'Relógio não encontrado' });
    }

    const relogioId = relogioRows[0].id;

    const [currentRows] = await pool.query(
      'SELECT matricula FROM relogio_funcionario WHERE relogio_id = ? AND status = 1',
      [relogioId]
    );
    const currentSet = new Set(currentRows.map(r => r.matricula));
    const desiredSet = new Set(matriculas);

    const toAdd = matriculas.filter(m => !currentSet.has(m));
    const toRemove = [...currentSet].filter(m => !desiredSet.has(m));

    let adicionados = 0;
    let removidos = 0;

    if (toAdd.length > 0) {
      const values = toAdd.map(m => [relogioId, m, 1]);
      await pool.query(
        `INSERT INTO relogio_funcionario (relogio_id, matricula, status)
         VALUES ?
         ON DUPLICATE KEY UPDATE status = 1`,
        [values]
      );
      adicionados = toAdd.length;
    }

    if (toRemove.length > 0) {
      await pool.query(
        'UPDATE relogio_funcionario SET status = 0 WHERE relogio_id = ? AND matricula IN (?)',
        [relogioId, toRemove]
      );
      removidos = toRemove.length;
    }

    let apiOk = false;
    let apiMessage = '';
    let tokens = req.body.tokens || [];
    if (!Array.isArray(tokens) || tokens.length === 0) {
      tokens = await getActiveTokens();
    }

    if (tokens.length === 0) {
      apiMessage = 'Nenhum token disponível — sincronização não enviada ao Ponto Certificado';
    } else {
      const lstFuncRel = [];
      for (const m of toAdd) {
        lstFuncRel.push({ MatriculaFuncionario: m, NumSerieRelogio: numSerie, Status: true });
      }
      for (const m of toRemove) {
        lstFuncRel.push({ MatriculaFuncionario: m, NumSerieRelogio: numSerie, Status: false });
      }

      if (lstFuncRel.length === 0) {
        apiOk = true;
        apiMessage = 'Nenhuma alteração a sincronizar com o Ponto Certificado';
      } else {
        for (const token of tokens) {
          let success = false;
          try {
            const r = await fetch(`${getBaseUrl()}/Api.svc/vinculaFuncionarioRelogio`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ lstFuncRel, tokenAcesso: token })
            });
            const body = await r.json().catch(() => ({ d: null }));
            const raw = body.d;
            if (r.ok && Array.isArray(raw) && raw.length > 0) {
              success = true;
            }
          } catch (e) {
            // token inválido, tenta próximo
          }

          if (!success) {
            let fallbackOk = true;
            if (toAdd.length > 0) {
              try {
                const r2 = await fetch(`${getBaseUrl()}/Api.svc/VinculaFuncionarioRelogioPorLista`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    vinculosFuncionarioRelogio: [{ MatriculasFuncionarios: toAdd, NumerosSerieRelogios: [numSerie], Vincular: true }],
                    tokenAcesso: token
                  })
                });
                const body2 = await r2.json().catch(() => ({ d: null }));
                if (!r2.ok || !Array.isArray(body2.d) || body2.d.length === 0) fallbackOk = false;
              } catch (e) {
                fallbackOk = false;
              }
            }
            if (toRemove.length > 0) {
              try {
                const r3 = await fetch(`${getBaseUrl()}/Api.svc/VinculaFuncionarioRelogioPorLista`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    vinculosFuncionarioRelogio: [{ MatriculasFuncionarios: toRemove, NumerosSerieRelogios: [numSerie], Vincular: false }],
                    tokenAcesso: token
                  })
                });
                const body3 = await r3.json().catch(() => ({ d: null }));
                if (!r3.ok || !Array.isArray(body3.d) || body3.d.length === 0) fallbackOk = false;
              } catch (e) {
                fallbackOk = false;
              }
            }
            success = fallbackOk;
          }

          if (success) {
            apiOk = true;
            apiMessage = 'Sincronização enviada com sucesso ao Ponto Certificado';
            break;
          }
        }
        if (!apiOk) {
          apiMessage = 'Falha ao enviar sincronização ao Ponto Certificado';
        }
      }
    }

    res.json({
      success: true,
      message: 'Sincronização local concluída',
      adicionados,
      removidos,
      apiVinculado: apiOk,
      apiMessage
    });
  } catch (error) {
    console.error('Erro em gerenciar funcionários do relógio:', error);
    res.status(500).json({ success: false, error: 'Erro ao gerenciar funcionários do relógio' });
  }
});

async function sincronizarComApi(numSerieRelogio, lstFuncRel, token) {
  try {
    const r = await fetch(`${getBaseUrl()}/Api.svc/vinculaFuncionarioRelogio`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lstFuncRel, tokenAcesso: token })
    });
    const body = await r.json().catch(() => ({ d: null }));
    const raw = body.d;
    return r.ok && Array.isArray(raw) && raw.length > 0;
  } catch {
    return false;
  }
}

async function sincronizarComApiFallback(matriculas, numSerieRelogio, vincular, token) {
  try {
    const r = await fetch(`${getBaseUrl()}/Api.svc/VinculaFuncionarioRelogioPorLista`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vinculosFuncionarioRelogio: [{ MatriculasFuncionarios: matriculas, NumerosSerieRelogios: [numSerieRelogio], Vincular: vincular }],
        tokenAcesso: token
      })
    });
    const body = await r.json().catch(() => ({ d: null }));
    const raw = body.d;
    return r.ok && Array.isArray(raw) && raw.length > 0;
  } catch {
    return false;
  }
}

async function processarLoteApi(lstFuncRel, matriculasVinculadas, matriculasDesvinculadas, numSerieRelogio, tokens) {
  let vinculadosOk = false;
  let desvinculadosOk = false;

  for (const token of tokens) {
    if (!vinculadosOk && lstFuncRel.some(f => f.Status === true)) {
      const apenasVincular = lstFuncRel.filter(f => f.Status === true);
      let ok = await sincronizarComApi(numSerieRelogio, lstFuncRel, token);
      if (!ok) {
        ok = await sincronizarComApiFallback(matriculasVinculadas, numSerieRelogio, true, token);
      }
      vinculadosOk = ok;
    }

    if (!desvinculadosOk && lstFuncRel.some(f => f.Status === false)) {
      const apenasDesvincular = lstFuncRel.filter(f => f.Status === false);
      let ok = await sincronizarComApi(numSerieRelogio, lstFuncRel, token);
      if (!ok) {
        let fallbackOk = true;
        if (matriculasVinculadas.length > 0) {
          fallbackOk = await sincronizarComApiFallback(matriculasVinculadas, numSerieRelogio, true, token);
        }
        if (fallbackOk && matriculasDesvinculadas.length > 0) {
          fallbackOk = await sincronizarComApiFallback(matriculasDesvinculadas, numSerieRelogio, false, token);
        }
        ok = fallbackOk;
      }
      desvinculadosOk = ok;
    }

    if (vinculadosOk || desvinculadosOk) break;
  }

  return { vinculadosOk, desvinculadosOk };
}

app.post('/api/relogios/:numSerie/funcionarios/sincronizar-api/preview', async (req, res) => {
  try {
    const { numSerie } = req.params;
    if (!numSerie) {
      return res.status(400).json({ success: false, error: 'numSerie é obrigatório' });
    }

    const [relogioRows] = await pool.query('SELECT id FROM relogios WHERE num_serie = ?', [numSerie]);
    if (relogioRows.length === 0) {
      return res.status(404).json({ success: false, error: 'Relógio não encontrado' });
    }
    const relogioId = relogioRows[0].id;

    const [vinculadasRows] = await pool.query(
      `SELECT rf.matricula, q.nome
       FROM relogio_funcionario rf
       INNER JOIN qrcod_2023 q ON rf.matricula = q.matricula
       WHERE rf.relogio_id = ? AND rf.status = 1
       ORDER BY q.nome ASC`,
      [relogioId]
    );

    const [naoVinculadasRows] = await pool.query(
      `SELECT q.matricula, q.nome
       FROM qrcod_2023 q
       WHERE q.matricula NOT IN (
         SELECT matricula FROM relogio_funcionario WHERE relogio_id = ? AND status = 1
       )
       ORDER BY q.nome ASC`,
      [relogioId]
    );

    res.json({
      success: true,
      aVincular: vinculadasRows.map(r => ({ matricula: r.matricula, nome: r.nome })),
      aDesvincular: naoVinculadasRows.map(r => ({ matricula: r.matricula, nome: r.nome })),
      totalVincular: vinculadasRows.length,
      totalDesvincular: naoVinculadasRows.length
    });
  } catch (error) {
    console.error('Erro em preview sincronizar-api:', error);
    res.status(500).json({ success: false, error: 'Erro ao gerar prévia da sincronização' });
  }
});

const TAMANHO_LOTE = 50;

app.post('/api/relogios/:numSerie/funcionarios/sincronizar-api', async (req, res) => {
  try {
    const { numSerie } = req.params;
    let { tokens, matriculasVincular, matriculasDesvincular } = req.body;
    if (!numSerie) {
      return res.status(400).json({ success: false, error: 'numSerie é obrigatório' });
    }
    if (!Array.isArray(tokens) || tokens.length === 0) {
      tokens = await getActiveTokens();
    }
    if (tokens.length === 0) {
      return res.json({ success: false, message: 'Nenhum token disponível' });
    }

    const [relogioRows] = await pool.query('SELECT id FROM relogios WHERE num_serie = ?', [numSerie]);
    if (relogioRows.length === 0) {
      return res.status(404).json({ success: false, error: 'Relógio não encontrado' });
    }

    let vinculadasLocal;
    let naoVinculadasLocal;

    if (Array.isArray(matriculasVincular) && Array.isArray(matriculasDesvincular)) {
      vinculadasLocal = matriculasVincular;
      naoVinculadasLocal = matriculasDesvincular;
    } else {
      const relogioId = relogioRows[0].id;
      const [vinculadasRows] = await pool.query(
        'SELECT matricula FROM relogio_funcionario WHERE relogio_id = ? AND status = 1',
        [relogioId]
      );
      vinculadasLocal = vinculadasRows.map(r => r.matricula);
      const vinculadasSet = new Set(vinculadasLocal);
      const [todasRows] = await pool.query('SELECT matricula FROM qrcod_2023');
      naoVinculadasLocal = todasRows.map(r => r.matricula).filter(m => !vinculadasSet.has(m));
    }

    let totalVinculados = 0;
    let totalDesvinculados = 0;
    let errosVinculacao = 0;
    let errosDesvinculacao = 0;

    for (let i = 0; i < vinculadasLocal.length; i += TAMANHO_LOTE) {
      const loteVinculadas = vinculadasLocal.slice(i, i + TAMANHO_LOTE);
      const lstFuncRel = loteVinculadas.map(m => ({ MatriculaFuncionario: m, NumSerieRelogio: numSerie, Status: true }));
      const { vinculadosOk } = await processarLoteApi(lstFuncRel, loteVinculadas, [], numSerie, tokens);
      if (vinculadosOk) {
        totalVinculados += loteVinculadas.length;
      } else {
        errosVinculacao += loteVinculadas.length;
      }
    }

    for (let i = 0; i < naoVinculadasLocal.length; i += TAMANHO_LOTE) {
      const loteDesvinculadas = naoVinculadasLocal.slice(i, i + TAMANHO_LOTE);
      const lstFuncRel = loteDesvinculadas.map(m => ({ MatriculaFuncionario: m, NumSerieRelogio: numSerie, Status: false }));
      const { desvinculadosOk } = await processarLoteApi(lstFuncRel, [], loteDesvinculadas, numSerie, tokens);
      if (desvinculadosOk) {
        totalDesvinculados += loteDesvinculadas.length;
      } else {
        errosDesvinculacao += loteDesvinculadas.length;
      }
    }

    res.json({
      success: true,
      vinculadosNaApi: totalVinculados,
      desvinculadosNaApi: totalDesvinculados,
      errosVinculacao,
      errosDesvinculacao,
      message: `Sincronização concluída: ${totalVinculados} vinculado(s), ${totalDesvinculados} desvinculado(s)${errosVinculacao > 0 || errosDesvinculacao > 0 ? `, ${errosVinculacao + errosDesvinculacao} erro(s)` : ''}`
    });
  } catch (error) {
    console.error('Erro em sincronizar-api:', error);
    res.status(500).json({ success: false, error: 'Erro ao sincronizar vínculos com a API' });
  }
});

app.post('/api/relogios/resync/preview', async (req, res) => {
  try {
    const { numSeries, tokens: clientTokens } = req.body;
    if (!numSeries || !Array.isArray(numSeries) || numSeries.length === 0) {
      return res.status(400).json({ success: false, error: 'numSeries (array) é obrigatório' });
    }

    let tokens = clientTokens || [];
    if (!Array.isArray(tokens) || tokens.length === 0) {
      tokens = await getActiveTokens();
    }
    if (tokens.length === 0) {
      return res.json({ success: false, error: 'Nenhum token disponível' });
    }

    const token = tokens[0];

    const [allEmployees] = await pool.query(
      'SELECT matricula, nome FROM qrcod_2023 WHERE ativo = 1'
    );
    const funcionarioMap = new Map(allEmployees.map(e => [e.matricula, e.nome]));
    const todasMatriculas = allEmployees.map(e => e.matricula);

    let totalAdicionados = 0;
    let totalRemovidos = 0;
    const erros = [];
    const porRelogio = [];

    for (const numSerie of numSeries) {
      const [relogioRows] = await pool.query('SELECT id FROM relogios WHERE num_serie = ?', [numSerie]);
      if (relogioRows.length === 0) {
        erros.push(`Relógio ${numSerie}: não encontrado`);
        continue;
      }
      const relogioId = relogioRows[0].id;

      const [localRows] = await pool.query(
        'SELECT matricula FROM relogio_funcionario WHERE relogio_id = ? AND status = 1',
        [relogioId]
      );
      const localSet = new Set(localRows.map(r => r.matricula));
      const todasSet = new Set(todasMatriculas);

      const aAdicionar = todasMatriculas
        .filter(m => !localSet.has(m))
        .map(m => ({ matricula: m, nome: funcionarioMap.get(m) || '' }));

      const aRemover = [...localSet]
        .filter(m => !todasSet.has(m))
        .map(m => ({ matricula: m, nome: funcionarioMap.get(m) || '' }));

      totalAdicionados += aAdicionar.length;
      totalRemovidos += aRemover.length;

      if (aAdicionar.length > 0 || aRemover.length > 0) {
        porRelogio.push({
          num_serie: numSerie,
          aAdicionar,
          aRemover
        });
      }
    }

    res.json({
      success: true,
      totalAdicionados,
      totalRemovidos,
      erros,
      porRelogio,
      message: `Prévia: ${totalAdicionados} serão vinculados, ${totalRemovidos} serão desvinculados em ${numSeries.length} relógio(s)`
    });
  } catch (error) {
    console.error('Erro em preview de resync:', error);
    res.status(500).json({ success: false, error: 'Erro ao gerar prévia de sincronização' });
  }
});

app.post('/api/relogios/resync', async (req, res) => {
  try {
    const { numSeries, tokens: clientTokens } = req.body;
    if (!numSeries || !Array.isArray(numSeries) || numSeries.length === 0) {
      return res.status(400).json({ success: false, error: 'numSeries (array) é obrigatório' });
    }

    let tokens = clientTokens || [];
    if (!Array.isArray(tokens) || tokens.length === 0) {
      tokens = await getActiveTokens();
    }
    if (tokens.length === 0) {
      return res.json({ success: false, error: 'Nenhum token disponível' });
    }

    const [allEmployees] = await pool.query(
      'SELECT matricula FROM qrcod_2023 WHERE ativo = 1'
    );
    const todasMatriculas = allEmployees.map(e => e.matricula);

    let totalAdicionados = 0;
    let totalRemovidos = 0;
    const erros = [];
    const now = new Date();

    for (const numSerie of numSeries) {
      const [relogioRows] = await pool.query('SELECT id FROM relogios WHERE num_serie = ?', [numSerie]);
      if (relogioRows.length === 0) {
        erros.push(`Relógio ${numSerie}: não encontrado`);
        continue;
      }
      const relogioId = relogioRows[0].id;

      const [localRows] = await pool.query(
        'SELECT matricula FROM relogio_funcionario WHERE relogio_id = ? AND status = 1',
        [relogioId]
      );
      const localSet = new Set(localRows.map(r => r.matricula));
      const todasSet = new Set(todasMatriculas);

      const toAdd = todasMatriculas.filter(m => !localSet.has(m));
      const toRemove = [...localSet].filter(m => !todasSet.has(m));

      const lstFuncRel = [
        ...toAdd.map(m => ({ MatriculaFuncionario: m, NumSerieRelogio: numSerie, Status: true })),
        ...toRemove.map(m => ({ MatriculaFuncionario: m, NumSerieRelogio: numSerie, Status: false }))
      ];

      let apiOk = false;
      if (lstFuncRel.length > 0) {
        for (const token of tokens) {
          let success = false;
          try {
            const r = await fetch(`${getBaseUrl()}/Api.svc/vinculaFuncionarioRelogio`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ lstFuncRel, tokenAcesso: token })
            });
            if (r.ok) {
              const data = await r.json();
              if (Array.isArray(data.d) && data.d.length > 0) {
                success = true;
              }
            }
          } catch (e) {
            // tenta próximo token
          }

          if (!success) {
            let fallbackOk = true;
            if (toAdd.length > 0) {
              try {
                const r2 = await fetch(`${getBaseUrl()}/Api.svc/VinculaFuncionarioRelogioPorLista`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    vinculosFuncionarioRelogio: [{ MatriculasFuncionarios: toAdd, NumerosSerieRelogios: [numSerie], Vincular: true }],
                    tokenAcesso: token
                  })
                });
                const body2 = await r2.json().catch(() => ({ d: null }));
                if (!r2.ok || !Array.isArray(body2.d) || body2.d.length === 0) fallbackOk = false;
              } catch (e) {
                fallbackOk = false;
              }
            }
            if (toRemove.length > 0) {
              try {
                const r3 = await fetch(`${getBaseUrl()}/Api.svc/VinculaFuncionarioRelogioPorLista`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    vinculosFuncionarioRelogio: [{ MatriculasFuncionarios: toRemove, NumerosSerieRelogios: [numSerie], Vincular: false }],
                    tokenAcesso: token
                  })
                });
                const body3 = await r3.json().catch(() => ({ d: null }));
                if (!r3.ok || !Array.isArray(body3.d) || body3.d.length === 0) fallbackOk = false;
              } catch (e) {
                fallbackOk = false;
              }
            }
            success = fallbackOk;
          }

          if (success) {
            apiOk = true;
            break;
          }
        }
      } else {
        apiOk = true;
      }

      if (!apiOk) {
        erros.push(`Relógio ${numSerie}: falha ao sincronizar na API`);
        continue;
      }

      if (toAdd.length > 0) {
        const values = toAdd.map(m => [relogioId, m, 1]);
        await pool.query(
          `INSERT INTO relogio_funcionario (relogio_id, matricula, status)
           VALUES ?
           ON DUPLICATE KEY UPDATE status = 1, atualizado_em = ?`,
          [values, now]
        );
      }
      if (toRemove.length > 0) {
        await pool.query(
          'UPDATE relogio_funcionario SET status = 0, atualizado_em = ? WHERE relogio_id = ? AND matricula IN (?)',
          [now, relogioId, toRemove]
        );
      }

      totalAdicionados += toAdd.length;
      totalRemovidos += toRemove.length;
    }

    res.json({
      success: true,
      totalAdicionados,
      totalRemovidos,
      erros,
      message: `Sincronização concluída: ${totalAdicionados} vinculados, ${totalRemovidos} desvinculados em ${numSeries.length} relógio(s)`
    });
  } catch (error) {
    console.error('Erro em resync de relógios:', error);
    res.status(500).json({ success: false, error: 'Erro ao sincronizar relógios' });
  }
});

// ── Relatórios agendados (envio por WhatsApp) ──────────────────────────────

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function serializeJsonArray(value) {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'string') {
    const s = value.trim();
    if (s.startsWith('[')) {
      const parsed = parseJsonArray(s);
      if (parsed.length > 0) return JSON.stringify(parsed);
    }
    return JSON.stringify(s.split(',').map((x) => x.trim()).filter(Boolean));
  }
  return JSON.stringify([]);
}

function serializeDias(value) {
  const arr = Array.isArray(value) ? value : String(value || '').split(',');
  return arr.map((n) => parseInt(n, 10)).filter((n) => !isNaN(n)).join(',');
}

function mapSchedule(row) {
  return {
    ...row,
    status: parseJsonArray(row.status),
    numeros: parseJsonArray(row.numeros),
    dias_semana: String(row.dias_semana || '')
      .split(',')
      .map((n) => parseInt(n, 10))
      .filter((n) => !isNaN(n)),
  };
}

async function executarAgendamento(schedule, { enviar = true, numerosOverride = null } = {}) {
  const hoje = new Date();
  const ref = schedule.dia_referencia
    ? relatorio.addDays(relatorio.formatYMD(hoje), -Number(schedule.dia_referencia))
    : relatorio.formatYMD(hoje);

  const report = await relatorio.buildReport(pool, schedule, ref);
  const message = relatorio.buildMessage(schedule, report);

  let envio = null;
  if (enviar) {
    const numeros = numerosOverride && numerosOverride.length ? numerosOverride : schedule.numeros;
    if (!numeros || numeros.length === 0) {
      envio = { success: false, error: 'Nenhum número configurado' };
    } else {
      const conectado = await whatsapp.ensureReady();
      if (!conectado) {
        envio = { success: false, error: 'WhatsApp não está conectado. Escaneie o QR Code na tela de Relatórios Agendados.' };
      } else {
        envio = await whatsapp.sendToMany(numeros, message);
      }
    }
  }

  return { report, message, envio };
}

let schedulerRunning = false;
const enviadosNoDia = new Set();

async function runDueSchedules() {
  if (schedulerRunning) return;
  schedulerRunning = true;
  try {
    const now = new Date();
    const hhmm = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    const dow = now.getDay();
    const hoje = relatorio.formatYMD(now);

    const [rows] = await pool.query('SELECT * FROM relatorio_agendado WHERE ativo = 1');
    for (const row of rows) {
      const schedule = mapSchedule(row);
      if (!schedule.dias_semana.includes(dow)) continue;
      if (schedule.hora !== hhmm) continue;

      const key = `${schedule.id}:${hoje}`;
      if (enviadosNoDia.has(key)) continue;
      if (schedule.ultimo_envio && relatorio.formatYMD(new Date(schedule.ultimo_envio)) === hoje) continue;

      try {
        const { report, envio } = await executarAgendamento(schedule, { enviar: true });
        const sucesso = Array.isArray(envio) && envio.length > 0 && envio.every((e) => e.success);

        if (sucesso) {
          enviadosNoDia.add(key);
          await pool.query('UPDATE relatorio_agendado SET ultimo_envio = NOW() WHERE id = ?', [schedule.id]);
          console.log(`[Relatórios] "${schedule.nome}" enviado (${report.total} item(ns))`);
        } else {
          const erro = Array.isArray(envio)
            ? envio.find((e) => !e.success)?.error
            : envio?.error;
          console.warn(`[Relatórios] "${schedule.nome}" não enviado: ${erro || 'falha desconhecida'}`);
        }
      } catch (e) {
        console.error(`[Relatórios] Erro no agendamento ${schedule.id}:`, e.message);
      }
    }
  } catch (e) {
    console.error('[Relatórios] Erro ao verificar agendamentos:', e.message);
  } finally {
    schedulerRunning = false;
  }
}

// ── Sincronização automática dos pontos do dia ──────────────────────────────
// O painel e os relatórios leem somente `marcacoes_ponto`. Sem este agendador,
// os pontos do dia atual só apareceriam depois de uma sincronização manual —
// os dias anteriores ficam preenchidos pela carga histórica, mas o dia
// corrente começa vazio a cada virada de data. Este ciclo importa os pontos
// novos de todas as origens ativas (ExataWeb e Ponto Certificado).
let pontosAutoRunning = false;
let pontosAutoTimer = null;

function envInteiroPositivo(nome, fallback) {
  const valor = Number(process.env[nome]);
  return Number.isFinite(valor) && valor > 0 ? Math.trunc(valor) : fallback;
}

function envLigado(nome, fallback = true) {
  const valor = process.env[nome];
  if (valor === undefined || valor === null || String(valor).trim() === '') return fallback;
  return !['0', 'false', 'nao', 'não', 'off'].includes(String(valor).trim().toLowerCase());
}

async function runPontosAutoSync() {
  if (pontosAutoRunning) return;
  if (!pool || !pontoSync || !exataSync) return;

  pontosAutoRunning = true;
  const iniciadoEm = Date.now();
  try {
    if (envLigado('SYNC_PONTOS_AUTO_EXATA', true)) {
      try {
        const conta = await exataSync.getContaExata();
        if (conta?.ativo) {
          const resultado = await exataSync.sincronizarPontos({
            modo: 'incremental',
            usuario: 'automatico',
            registrarAuditoria: false,
          });
          console.log(
            `[Pontos automáticos] Exata ${resultado.status}: ` +
            `${resultado.inseridos} novo(s), ${resultado.atualizados} atualizado(s), ` +
            `${resultado.baixados} baixado(s), baixa ${resultado.baixaHabilitada ? 'ativa' : 'desligada'}`
          );
        }
      } catch (erro) {
        console.warn('[Pontos automáticos] Exata:', erro?.message || erro);
      }
    }

    if (envLigado('SYNC_PONTOS_AUTO_PONTO_CERTIFICADO', true)) {
      try {
        const resultado = await pontoSync.runMarcacoesSync({
          modo: 'incremental',
          usuario: 'automatico',
          registrarAuditoria: false,
        });
        const inseridos = (resultado.empresas || []).reduce(
          (total, empresa) => total + (empresa.marcacoes?.inseridos || 0),
          0
        );
        const atualizados = (resultado.empresas || []).reduce(
          (total, empresa) => total + (empresa.marcacoes?.atualizados || 0),
          0
        );
        console.log(
          `[Pontos automáticos] Ponto Certificado ${resultado.status}: ` +
          `${inseridos} novo(s), ${atualizados} atualizado(s)`
        );
      } catch (erro) {
        const mensagem = erro?.message || String(erro);
        // Sem empresas da Ponto Certificado configuradas é um cenário normal.
        if (!/Nenhuma empresa/i.test(mensagem)) {
          console.warn('[Pontos automáticos] Ponto Certificado:', mensagem);
        }
      }
    }
  } finally {
    const duracao = Date.now() - iniciadoEm;
    console.log(`[Pontos automáticos] Ciclo finalizado em ${duracao}ms`);
    pontosAutoRunning = false;
  }
}

function iniciarSincronizacaoAutomaticaPontos() {
  if (!envLigado('SYNC_PONTOS_AUTO', true)) {
    console.log('Sincronização automática de pontos desativada (SYNC_PONTOS_AUTO=0)');
    return;
  }

  const minutos = Math.min(Math.max(envInteiroPositivo('SYNC_PONTOS_INTERVALO_MIN', 10), 1), 1440);
  const intervaloMs = minutos * 60 * 1000;

  // Primeira execução após a subida do servidor, quando o banco já está pronto.
  setTimeout(runPontosAutoSync, 20 * 1000).unref?.();

  if (pontosAutoTimer) clearInterval(pontosAutoTimer);
  pontosAutoTimer = setInterval(runPontosAutoSync, intervaloMs);
  pontosAutoTimer.unref?.();

  console.log(`Sincronização automática de pontos iniciada (a cada ${minutos}min)`);
}

// GET /api/relatorios-agendados
app.get('/api/relatorios-agendados', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM relatorio_agendado ORDER BY nome ASC');
    res.json({ success: true, relatorios: rows.map(mapSchedule) });
  } catch (e) {
    console.error('Erro ao listar relatórios agendados:', e);
    res.status(500).json({ success: false, error: 'Erro ao listar relatórios agendados' });
  }
});

// POST /api/relatorios-agendados
app.post('/api/relatorios-agendados', async (req, res) => {
  const { nome, status, empresa_id, empresa_nome, local_id, local_nome, dias_semana, hora, dia_referencia, numeros, ativo, criado_por } = req.body;
  if (!nome || !hora) {
    return res.status(400).json({ success: false, error: 'Nome e horário são obrigatórios' });
  }
  try {
    const [result] = await pool.query(
      `INSERT INTO relatorio_agendado
         (nome, status, empresa_id, empresa_nome, local_id, local_nome, dias_semana, hora, dia_referencia, numeros, ativo, criado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        nome,
        serializeJsonArray(status),
        empresa_id || null,
        empresa_nome || null,
        local_id || null,
        local_nome || null,
        serializeDias(dias_semana) || '1,2,3,4,5,6',
        hora,
        dia_referencia || 0,
        serializeJsonArray(numeros),
        ativo !== undefined ? (ativo ? 1 : 0) : 1,
        criado_por || null,
      ]
    );
    const [rows] = await pool.query('SELECT * FROM relatorio_agendado WHERE id = ?', [result.insertId]);
    res.json({ success: true, relatorio: mapSchedule(rows[0]), message: 'Relatório agendado criado com sucesso' });
  } catch (e) {
    console.error('Erro ao criar relatório agendado:', e);
    res.status(500).json({ success: false, error: 'Erro ao criar relatório agendado' });
  }
});

// PUT /api/relatorios-agendados/:id
app.put('/api/relatorios-agendados/:id', async (req, res) => {
  const { id } = req.params;
  const { nome, status, empresa_id, empresa_nome, local_id, local_nome, dias_semana, hora, dia_referencia, numeros, ativo } = req.body;
  if (!nome || !hora) {
    return res.status(400).json({ success: false, error: 'Nome e horário são obrigatórios' });
  }
  try {
    await pool.query(
      `UPDATE relatorio_agendado
       SET nome = ?, status = ?, empresa_id = ?, empresa_nome = ?, local_id = ?, local_nome = ?,
           dias_semana = ?, hora = ?, dia_referencia = ?, numeros = ?, ativo = ?
       WHERE id = ?`,
      [
        nome,
        serializeJsonArray(status),
        empresa_id || null,
        empresa_nome || null,
        local_id || null,
        local_nome || null,
        serializeDias(dias_semana) || '1,2,3,4,5,6',
        hora,
        dia_referencia || 0,
        serializeJsonArray(numeros),
        ativo !== undefined ? (ativo ? 1 : 0) : 1,
        id,
      ]
    );
    const [rows] = await pool.query('SELECT * FROM relatorio_agendado WHERE id = ?', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Relatório agendado não encontrado' });
    }
    res.json({ success: true, relatorio: mapSchedule(rows[0]), message: 'Relatório agendado atualizado com sucesso' });
  } catch (e) {
    console.error('Erro ao atualizar relatório agendado:', e);
    res.status(500).json({ success: false, error: 'Erro ao atualizar relatório agendado' });
  }
});

// DELETE /api/relatorios-agendados/:id
app.delete('/api/relatorios-agendados/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const [result] = await pool.query('DELETE FROM relatorio_agendado WHERE id = ?', [id]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Relatório agendado não encontrado' });
    }
    res.json({ success: true, message: 'Relatório agendado removido com sucesso' });
  } catch (e) {
    console.error('Erro ao remover relatório agendado:', e);
    res.status(500).json({ success: false, error: 'Erro ao remover relatório agendado' });
  }
});

// POST /api/relatorios-agendados/:id/testar — gera e envia agora (ignora dia/hora)
app.post('/api/relatorios-agendados/:id/testar', async (req, res) => {
  const { id } = req.params;
  try {
    const [rows] = await pool.query('SELECT * FROM relatorio_agendado WHERE id = ?', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Relatório agendado não encontrado' });
    }
    const schedule = mapSchedule(rows[0]);
    const numerosOverride = parseJsonArray(req.body?.numeros);
    const { report, message, envio } = await executarAgendamento(schedule, {
      enviar: true,
      numerosOverride: numerosOverride.length ? numerosOverride : null,
    });
    res.json({ success: true, total: report.total, message, envio });
  } catch (e) {
    console.error('Erro ao testar relatório agendado:', e);
    res.status(500).json({ success: false, error: 'Erro ao testar relatório agendado' });
  }
});

// ── WhatsApp ───────────────────────────────────────────────────────────────

app.get('/api/whatsapp/status', async (req, res) => {
  try {
    res.json({ success: true, ...(await whatsapp.getStatus()) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// A conexão também responde na hora: a abertura do navegador pode demorar
// (inclusive travar) e a UI acompanha o progresso pelo /status.
app.post('/api/whatsapp/conectar', async (req, res) => {
  try {
    const atual = await whatsapp.getStatus();
    if (!atual.available) {
      return res.json({ success: false, error: atual.error, ...atual });
    }
    whatsapp.init().catch((e) => {
      console.error('[WhatsApp] Falha ao conectar:', e);
    });
    res.json({ success: true, ...(await whatsapp.getStatus()) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Reinício forçado: encerra o navegador travado, limpa locks e inicia de novo.
// Responde na hora (a UI acompanha pelo /status) para não prender a requisição
// enquanto o navegador antigo é encerrado.
app.post('/api/whatsapp/reiniciar', async (req, res) => {
  try {
    whatsapp.restart().catch((e) => {
      console.error('[WhatsApp] Falha no reinício:', e);
    });
    res.json({ success: true, ...(await whatsapp.getStatus()) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/whatsapp/desconectar', async (req, res) => {
  try {
    await whatsapp.logout();
    res.json({ success: true, ...(await whatsapp.getStatus()) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Inicializar servidor
async function startServer() {
  await initializeDatabase();

  // Verificador dos agendamentos (a cada 30s)
  setInterval(runDueSchedules, 30 * 1000);
  console.log('Agendador de relatórios iniciado (verificação a cada 30s)');

  // Importa periodicamente os pontos do dia atual de todas as origens.
  iniciarSincronizacaoAutomaticaPontos();
  
  // Servir arquivos estáticos do Angular (Production Build)
  const distPath = path.join(__dirname, '../dist/controleApontamento/browser');
  app.use(express.static(distPath, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
      } else if (filePath.endsWith('.js')) {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      } else if (filePath.endsWith('.css')) {
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
      } else if (filePath.endsWith('.json')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
    }
  }));

  // Rota catch-all para Single Page Application (Angular)
  app.get('*', (req, res) => {
    // Se não for uma rota de API, serve o index.html
    if (!req.url.startsWith('/api')) {
      res.sendFile(path.join(distPath, 'index.html'));
    }
  });

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Servidor rodando na rede local na porta ${PORT}`);
    console.log(`Acesse através de: http://localhost:${PORT}`);
    console.log(`Ou pelo IP da sua máquina: http://[SEU-IP]:${PORT}`);
  });

  // Node encerra requisições após 5 minutos por padrão; aumentamos o limite
  // para não cortar a geração de relatórios grandes.
  server.requestTimeout = 15 * 60 * 1000;
  server.headersTimeout = 15 * 60 * 1000;
  server.timeout = 15 * 60 * 1000;
}

startServer();
