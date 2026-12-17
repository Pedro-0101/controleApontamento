import { Component, computed, effect, inject, OnInit, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { LucideAngularModule } from 'lucide-angular';
import { MarcacaoApiService } from '../../core/services/marcacao-api/marcacao-api.service';
import { EmployeeService } from '../../core/services/employee/employee.service';
import { RelogioService } from '../../core/services/relogio/relogio.service';
import { Marcacao } from '../../models/marcacao/marcacao';
import { Employee } from '../../models/employee/employee';
import { Relogio } from '../../models/relogio/relogio';
import { Pagination } from '../../shared/pagination/pagination';
import { MarcacaoDia } from '../../models/marcacaoDia/marcacao-dia';
import { DateHelper } from '../../core/helpers/dateHelper';
import { formatarComentarios } from '../../core/helpers/comentarioHelper';
import { MarcacaoService } from '../../core/services/marcacao/marcacao.service';
import { MultiSelectDropdown } from '../../shared/multi-select-dropdown/multi-select-dropdown';
import { ToastService } from '../../core/services/toast/toast.service';
import { TitleCaseCustomPipe } from '../../shared/pipes/title-case-custom.pipe';
import { AdmUnitService } from '../../core/services/admUnits/adm-unit.service';
import { AdmUnit } from '../../models/admUnit/adm-unit';
import { AuditLog, AuditLogService } from '../../core/services/audit-log/audit-log.service';
import { AuthService } from '../../core/services/auth/auth.service';

type TipoRelatorio = 'espelho' | 'vr' | 'faltas' | 'usuario';

interface GrupoDiaUsuario {
  dataIso: string;
  dataFormatada: string;
  diaSemana: string;
  dias: MarcacaoDia[];
}

interface AcaoUsuarioDia {
  id: number;
  usuario: string;
  acao: string;
  tabela: string;
  matricula: string;
  data: string; // YYYY-MM-DD (dia lógico afetado)
  descricao: string;
  timestamp: string;
}

// Status conhecidos de um dia. Usado como base do filtro de status;
// status vindos de eventos também são adicionados dinamicamente após a geração.
const STATUS_OPTIONS_BASE: string[] = [
  'Atraso',
  'Falta',
  'Incompleto',
  'Ok',
  'Outro',
  'Pendente',
  'Em andamento',
  'Corrigido',
  'Falta Confirmada',
  'Descontar Atraso',
  'BH',
  'BH do Atraso',
  'Folga',
  'Ferias',
  'Férias',
  'Feriado',
  'Atestado',
  'Afastado',
  'Suspensao',
  'Licença Maternidade/ Paternidade',
  'Licença Nojo',
  'Licença Casamento',
  'Não bate ponto'
];

interface FaltaConfirmadaResultado {
  matricula: string;
  nome: string;
  empresa: string;
  cargo: string;
  local: string;
  quantidadeFaltas: number;
}

interface FuncParaPDF {
  matricula: string;
  nome: string;
  cargo: string;
  empresa: string;
  dias: MarcacaoDia[];
  fillColors?: [number, number, number][];
}

interface VRMotivo {
  tipo: 'menos_90_dias' | 'falta' | 'atestado' | 'atraso' | 'pontos_manuais';
  descricao: string;
}

interface VRResultado {
  matricula: string;
  nome: string;
  empresa: string;
  cargo: string;
  motivos: VRMotivo[];
}

@Component({
  selector: 'app-relatorios',
  standalone: true,
  imports: [CommonModule, FormsModule, LucideAngularModule, Pagination, MultiSelectDropdown, TitleCaseCustomPipe],
  templateUrl: './relatorios.html',
  styleUrl: './relatorios.css'
})

export class Relatorios {
  private marcacaoApiService = inject(MarcacaoApiService);
  private employeeService = inject(EmployeeService);
  private relogioService = inject(RelogioService);
  private marcacaoService = inject(MarcacaoService);
  private toastService = inject(ToastService);
  private admUnitService = inject(AdmUnitService);
  private auditLogService = inject(AuditLogService);
  private authService = inject(AuthService);

  // Form data
  dataInicio = signal('');
  dataFim = signal('');
  selectedEmployees = signal<string[]>([]);
  selectedCompanies = signal<string[]>([]);
  selectedLocations = signal<string[]>([]);
  selectedClock = signal('');
  selectedStatuses = signal<string[]>([]);
  selectedUsers = signal<string[]>([]);

  // Ações do(s) usuário(s) selecionado(s) no período, usadas para filtrar dias
  acoesUsuario = signal<AcaoUsuarioDia[]>([]);
  private acoesPorDiaMap = computed(() => {
    const map = new Map<string, AcaoUsuarioDia[]>();
    for (const acao of this.acoesUsuario()) {
      const key = `${String(acao.matricula).trim()}|${acao.data}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(acao);
    }
    return map;
  });

  // Status encontrados no último relatório gerado (inclui status de eventos)
  private statusVistos = signal<string[]>([]);
  statusOptions = computed(() => {
    const todos = [...STATUS_OPTIONS_BASE, ...this.statusVistos()];
    return [...new Set(todos)].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  });

  // Options
  employees = signal<Employee[]>([]);
  companies = signal<string[]>([]);
  locations = signal<AdmUnit[]>([]);
  relogios = signal<Relogio[]>([]);
  users = signal<string[]>([]);

  // Report data
  marcacoes = signal<Marcacao[]>([]);
  marcacoesPorDia = signal<MarcacaoDia[]>([]);
  isLoading = signal(false);
  hasGenerated = signal(false);

  // Tipo de relatório
  tipoRelatorio = signal<TipoRelatorio>('espelho');
  maxPontosManualVR = signal(0);
  resultadosVR = signal<VRResultado[]>([]);
  resultadosFaltas = signal<FaltaConfirmadaResultado[]>([]);

  readonly resultadosVRExperiencia = computed(() => 
    this.resultadosVR().filter(r => r.motivos.some(m => m.tipo === 'menos_90_dias'))
  );

  readonly resultadosVRPendencias = computed(() => 
    this.resultadosVR().filter(r => !r.motivos.some(m => m.tipo === 'menos_90_dias'))
  );

  // Agrupamento por data do relatório de ações por usuário
  readonly diasAgrupadosUsuario = computed<GrupoDiaUsuario[]>(() => {
    const mapa = new Map<string, GrupoDiaUsuario>();
    for (const dia of this.marcacoesPorDia()) {
      const dataIso = DateHelper.toIsoDate(dia.data).substring(0, 10);
      if (!mapa.has(dataIso)) {
        mapa.set(dataIso, {
          dataIso,
          dataFormatada: dia.getDataFormatada(),
          diaSemana: dia.getDiaSemana(),
          dias: []
        });
      }
      mapa.get(dataIso)!.dias.push(dia);
    }

    return [...mapa.values()]
      .sort((a, b) => a.dataIso.localeCompare(b.dataIso))
      .map(grupo => ({
        ...grupo,
        dias: [...grupo.dias].sort((a, b) => a.nome.localeCompare(b.nome))
      }));
  });

  // Pagination
  currentPage = signal(1);
  itemsPerPage = signal(25);

  incluirResumoNoPDF = signal(true);

  // Period saved at generation time (used by PDF export)
  periodoGerado = '';

  async ngOnInit() {
    await this.loadInitialData();
    this.setDefaultDates();
  }

  async loadInitialData() {
    try {
      this.isLoading.set(true);
      const [emps, clocks, locs, users] = await Promise.all([
        this.employeeService.getAllEmployees(),
        this.relogioService.updateRelogios(),
        this.admUnitService.getUnits(),
        this.authService.getAdminUsers()
      ]);
      
      const activeEmps = emps.filter(e => e.ativo === 1);
      this.employees.set(activeEmps);
      this.relogios.set(clocks);
      this.locations.set(locs);
      this.users.set(users);

      // Extract unique locations directly from employees to ensure matching values
      const distinctLocations = [...new Set(activeEmps.map(e => e.local).filter(l => !!l))].sort();
      this.locations.set(locs.filter(l => distinctLocations.includes(l.descricao))); // keep locations that exist in employees

      const distinctCompanies = [...new Set(activeEmps.map(e => e.empresa).filter(c => !!c))].sort();
      this.companies.set(distinctCompanies);
    } catch (error) {
      console.error('Erro ao carregar dados iniciais:', error);
    } finally {
      this.isLoading.set(false);
    }
  }

  // Filtered employees based on selected companies and locations
  filteredEmployees = computed(() => {
    const selectedComp = this.selectedCompanies();
    const selectedLoc = this.selectedLocations();
    let emps = this.employees();
    
    if (selectedComp.length > 0) {
      emps = emps.filter((e: Employee) => selectedComp.includes(e.empresa));
    }
    
    if (selectedLoc.length > 0) {
      const normalizedLocs = selectedLoc.map(l => l.trim().toUpperCase());
      emps = emps.filter((e: Employee) => {
        const empLocal = (e.local || '').trim().toUpperCase();
        return normalizedLocs.includes(empLocal);
      });
    }
    
    return emps;
  });

  // Mock list of "Employees" to reuse multi-select for companies
  companyOptions = computed(() => {
    return this.companies().map(c => ({
      id: 0,
      nome: c,
      matricula: c,
      empresa: c,
      local: '',
      cargo: '',
      ativo: 1
    } as Employee));
  });

  // Mock list of "Employees" to reuse multi-select for locations
  locationOptions = computed(() => {
    const uniqueLocs = [...new Set(this.employees().map(e => (e.local || '').trim().toUpperCase()).filter(l => !!l))].sort();
    return uniqueLocs.map(l => ({
      id: 0,
      nome: l,
      matricula: l,
      empresa: '',
      local: l,
      cargo: '',
      ativo: 1
    } as Employee));
  });

  setDefaultDates() {
    const hoje = new Date();
    const primeiroDiaMes = new Date(hoje.getFullYear(), hoje.getMonth(), 1);

    this.dataFim.set(this.formatDateToInput(hoje));
    this.dataInicio.set(this.formatDateToInput(primeiroDiaMes));
  }

  formatDateToInput(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  formatDateToDDMMYYYY(dateStr: string): string {
    // Convert YYYY-MM-DD to DD/MM/YYYY
    const [year, month, day] = dateStr.split('-');
    return `${day}/${month}/${year}`;
  }

  async gerarRelatorio() {
    if (!this.dataInicio() || !this.dataFim()) {
      this.toastService.warning('Por favor, informe data de início e fim.');
      return;
    }

    if (this.tipoRelatorio() === 'usuario' && this.selectedUsers().length === 0) {
      this.toastService.warning('Selecione ao menos um usuário para gerar o relatório de ações.');
      return;
    }

    // Validate date range (max 31 days)
    const inicio = new Date(this.dataInicio());
    const fim = new Date(this.dataFim());
    const diffDays = Math.ceil((fim.getTime() - inicio.getTime()) / (1000 * 60 * 60 * 24));

    if (diffDays > 31) {
      this.toastService.warning('O período máximo permitido é de 31 dias.');
      return;
    }

    if (diffDays < 0) {
      this.toastService.warning('A data de início deve ser anterior à data de fim.');
      return;
    }

    this.isLoading.set(true);
    this.currentPage.set(1);

    // Save period now so PDF export always shows the dates used for this report
    this.periodoGerado = `${this.formatDateToDDMMYYYY(this.dataInicio())} a ${this.formatDateToDDMMYYYY(this.dataFim())}`;

    try {
      const dataInicioDDMMYYYY = this.formatDateToDDMMYYYY(this.dataInicio());

      // Ajuste: adicionar sempre um dia ao dataFim para garantir que o último dia seja incluído
      // Usar split para evitar problemas de timezone com new Date()
      const parts = this.dataFim().split('-');
      const dataFimObj = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
      dataFimObj.setDate(dataFimObj.getDate() + 1);

      const dataFimDDMMYYYY = this.formatDateToDDMMYYYY(this.formatDateToInput(dataFimObj));

      const usuariosSelecionados = this.tipoRelatorio() === 'usuario' ? this.selectedUsers() : [];
      const acoesPromise: Promise<AuditLog[]> = usuariosSelecionados.length > 0
        ? this.auditLogService.getAcoesPorUsuario({
            dataInicio: this.dataInicio(),
            dataFim: this.dataFim(),
            usuarios: usuariosSelecionados
          })
        : Promise.resolve([]);

      let result: Marcacao[] = [];

      // Determine which scenario to use
      if (this.selectedEmployees().length > 0 && this.selectedClock()) {
        // Scenario 4: Employees + Clock — busca por relógio e filtra por funcionários no cliente
        const allByClock = await this.marcacaoApiService.getMarcacoesByRelogio(
          this.selectedClock(),
          dataInicioDDMMYYYY,
          dataFimDDMMYYYY
        );
        const selectedSet = new Set(this.selectedEmployees());
        result = allByClock.filter(m => selectedSet.has(m.matriculaFuncionario));
      } else if (this.selectedEmployees().length > 0) {
        // Scenario 3: Employees only — busca tudo e filtra por funcionários no cliente
        const allMarcacoes = await this.marcacaoApiService.getAllMarcacoes(
          dataInicioDDMMYYYY,
          dataFimDDMMYYYY
        );
        const selectedSet = new Set(this.selectedEmployees());
        result = allMarcacoes.filter(m => selectedSet.has(m.matriculaFuncionario));
      } else if (this.selectedClock()) {
        // Scenario 2: Clock only
        result = await this.marcacaoApiService.getMarcacoesByRelogio(
          this.selectedClock(),
          dataInicioDDMMYYYY,
          dataFimDDMMYYYY
        );
      } else {
        // Scenario 1: All
        result = await this.marcacaoApiService.getAllMarcacoes(
          dataInicioDDMMYYYY,
          dataFimDDMMYYYY
        );
      }

      this.marcacoes.set(result);

      // Ações registradas pelos usuários selecionados, por dia lógico afetado
      const logsUsuarios = await acoesPromise;
      const acoesUsuarios = usuariosSelecionados.length > 0
        ? this.transformarAcoes(logsUsuarios, this.dataInicio(), this.dataFim())
        : [];
      this.acoesUsuario.set(acoesUsuarios);

      // Format by day like main table
      // Format by day using the shared service logic
      // Determine target matriculas for optimization/filtering
      let targetMatriculas: string[] | undefined = undefined;
      if (this.selectedEmployees().length > 0) {
        targetMatriculas = this.selectedEmployees();
      } else if (this.selectedCompanies().length > 0) {
        targetMatriculas = this.filteredEmployees().map(e => e.matricula);
      }

      // Com filtro de usuário, restringe aos funcionários/dias que tiveram ação
      if (usuariosSelecionados.length > 0) {
        const matriculasComAcao = [...new Set(acoesUsuarios.map(a => a.matricula))];
        if (targetMatriculas) {
          const acaoSet = new Set(matriculasComAcao);
          targetMatriculas = targetMatriculas.filter(m => acaoSet.has(String(m).trim()));
        } else {
          targetMatriculas = matriculasComAcao;
        }
      }

      const marcacoesOrdenadas = result.sort((a, b) => a.cpf.localeCompare(b.cpf));

      // Use original end date for display/formatting so it doesn't show the extra day
      const originalDataFimDDMMYYYY = this.formatDateToDDMMYYYY(this.dataFim());

      let marcacoesPorDia: MarcacaoDia[] = [];
      if (usuariosSelecionados.length > 0 && (!targetMatriculas || targetMatriculas.length === 0)) {
        marcacoesPorDia = [];
      } else {
        marcacoesPorDia = await this.marcacaoService.formatarMarcacoesPorDia(
          marcacoesOrdenadas,
          dataInicioDDMMYYYY,
          originalDataFimDDMMYYYY,
          targetMatriculas
        );
      }

      // Filtra somente os dias em que os usuários selecionados mexeram
      if (usuariosSelecionados.length > 0) {
        marcacoesPorDia = this.filtrarDiasPorAcoes(marcacoesPorDia, acoesUsuarios);
      }

      // Mantém disponíveis para o filtro todos os status presentes no período
      this.statusVistos.set([
        ...new Set(marcacoesPorDia.map(dia => this.getStatusRelatorio(dia, dia.matricula)))
      ]);

      // Sem status selecionado, o relatório traz todos os dias
      this.marcacoesPorDia.set(this.filtrarPorStatus(marcacoesPorDia));
      if (this.tipoRelatorio() === 'vr') this.calcularNaoAptosVR();
      if (this.tipoRelatorio() === 'faltas') this.calcularFaltasConfirmadas();
      this.hasGenerated.set(true);
    } catch (error) {
      console.error('Erro ao gerar relatório:', error);
      alert('Erro ao gerar relatório. Verifique sua conexão e tente novamente.');
    } finally {
      this.isLoading.set(false);
    }
  }

  limparFiltros() {
    this.selectedEmployees.set([]);
    this.selectedCompanies.set([]);
    this.selectedLocations.set([]);
    this.selectedClock.set('');
    this.selectedStatuses.set([]);
    this.selectedUsers.set([]);
    this.acoesUsuario.set([]);
    this.statusVistos.set([]);
    this.setDefaultDates();
    this.marcacoes.set([]);
    this.marcacoesPorDia.set([]);
    this.resultadosVR.set([]);
    this.resultadosFaltas.set([]);
    this.hasGenerated.set(false);
    this.currentPage.set(1);
    this.periodoGerado = '';
  }

  onEmployeeSelectionChange(selected: string[]) {
    this.selectedEmployees.set(selected);
  }

  onCompanySelectionChange(selected: string[]) {
    this.selectedCompanies.set(selected);
    // Clear employees that are no longer in the filtered list
    const filteredMatriculas = this.filteredEmployees().map(e => e.matricula);
    this.selectedEmployees.update(current => current.filter(m => filteredMatriculas.includes(m)));
  }

  onLocationSelectionChange(selected: string[]) {
    this.selectedLocations.set(selected);
    // Clear employees that are no longer in the filtered list
    const filteredMatriculas = this.filteredEmployees().map(e => e.matricula);
    this.selectedEmployees.update(current => current.filter(m => filteredMatriculas.includes(m)));
  }

  onStatusSelectionChange(selected: string[]) {
    this.selectedStatuses.set(selected);
  }

  onUserSelectionChange(selected: string[]) {
    this.selectedUsers.set(selected);
  }

  // ── Filtro por usuário (auditoria) ────────────────────────────────────────

  private normalizarDataIso(raw: any): string | null {
    if (!raw) return null;
    const s = String(raw).trim();
    if (!s) return null;

    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    if (/^\d{4}-\d{2}-\d{2}/.test(s) && !s.includes('T')) return s.substring(0, 10);

    if (/^\d{2}\/\d{2}\/\d{4}/.test(s)) {
      const [d, m, y] = s.substring(0, 10).split('/');
      return `${y}-${m}-${d}`;
    }

    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }
    return null;
  }

  private somarDiaIso(iso: string, dias: number): string {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + dias);
    return this.formatDateToInput(dt);
  }

  private transformarAcoes(logs: AuditLog[], dataInicio: string, dataFim: string): AcaoUsuarioDia[] {
    const acoes: AcaoUsuarioDia[] = [];

    for (const log of logs) {
      const dn = log.dados_novos || {};
      const da = log.dados_antigos || {};
      const matricula = String(
        log.matricula_funcionario ||
        dn.matricula ||
        da.matricula ||
        dn.matricula_funcionario ||
        da.matricula_funcionario ||
        ''
      ).trim();
      if (!matricula) continue;

      let data = this.normalizarDataIso(
        log.data_marcacao ?? dn.data ?? da.data ?? dn.data_marcacao ?? da.data_marcacao
      );
      if (!data) continue;

      // Ponto manual lançado antes das 05:00 pertence ao dia lógico anterior.
      if (log.tabela === 'ponto_manual') {
        const hora = String(dn.hora ?? da.hora ?? '');
        const hh = parseInt(hora.split(':')[0], 10);
        if (!isNaN(hh) && hh < 5) {
          data = this.somarDiaIso(data, -1);
        }
      }

      if (data < dataInicio || data > dataFim) continue;

      acoes.push({
        id: log.id,
        usuario: log.usuario || 'Sistema',
        acao: log.acao,
        tabela: log.tabela,
        matricula,
        data,
        descricao: this.descreverAcao(log, dn, da),
        timestamp: log.timestamp
      });
    }

    return acoes.sort((a, b) => {
      const cmp = String(a.timestamp || '').localeCompare(String(b.timestamp || ''));
      return cmp !== 0 ? cmp : a.id - b.id;
    });
  }

  private descreverAcao(log: AuditLog, dn: any, da: any): string {
    const hora = (v: any) => (v ? String(v).substring(0, 5) : '');

    if (log.tabela === 'comentario_dia') {
      if (log.acao === 'CREATE') {
        const texto = String(dn.comentario || '').trim();
        return texto ? `Adicionou comentário: "${texto}"` : 'Adicionou comentário';
      }
      return `${log.acao} em comentário`;
    }

    if (log.tabela === 'ponto_manual') {
      if (log.acao === 'CREATE' && dn.hora) return `Inseriu ponto ${hora(dn.hora)}`;
      if (log.acao === 'UPDATE' && dn.hora) {
        return da.hora
          ? `Alterou ponto de ${hora(da.hora)} para ${hora(dn.hora)}`
          : `Alterou ponto para ${hora(dn.hora)}`;
      }
      if (log.acao === 'DELETE' && da.hora) return `Removeu ponto ${hora(da.hora)}`;
      return `${log.acao} em ponto manual`;
    }

    if (log.tabela === 'marcacao_desconsiderada') {
      const h = hora(dn.hora || da.hora);
      if (log.acao === 'IGNORE_POINT') return `Desconsiderou ponto${h ? ' ' + h : ''}`;
      if (log.acao === 'UNIGNORE_POINT') return `Reconsiderou ponto${h ? ' ' + h : ''}`;
      return `${log.acao} em marcação`;
    }

    return `${log.acao} em ${log.tabela}`;
  }

  private filtrarDiasPorAcoes(dias: MarcacaoDia[], acoes: AcaoUsuarioDia[]): MarcacaoDia[] {
    const chaves = new Set(acoes.map(a => `${String(a.matricula).trim()}|${a.data}`));
    return dias.filter(dia => {
      const dataIso = DateHelper.toIsoDate(dia.data).substring(0, 10);
      return chaves.has(`${String(dia.matricula).trim()}|${dataIso}`);
    });
  }

  getAcoesDoDia(dia: MarcacaoDia): AcaoUsuarioDia[] {
    const dataIso = DateHelper.toIsoDate(dia.data).substring(0, 10);
    return this.acoesPorDiaMap().get(`${String(dia.matricula).trim()}|${dataIso}`) || [];
  }

  formatarHoraAcao(timestamp: string): string {
    if (!timestamp) return '';
    const partes = String(timestamp).split(' ');
    return partes.length > 1 ? partes[1].substring(0, 5) : '';
  }

  private filtrarPorStatus(dias: MarcacaoDia[]): MarcacaoDia[] {
    const selecionados = this.selectedStatuses();
    if (selecionados.length === 0) return dias;

    const statusSet = new Set(selecionados);
    return dias.filter(dia => statusSet.has(this.getStatusRelatorio(dia, dia.matricula)));
  }

  // Pagination helpers
  get paginatedMarcacoes() {
    const start = (this.currentPage() - 1) * this.itemsPerPage();
    const end = start + this.itemsPerPage();
    return this.marcacoes().slice(start, end);
  }

  get totalMarcacoesFiltradas(): number {
    return this.marcacoesPorDia().reduce((total, dia) => total + dia.marcacoes.length, 0);
  }

  get paginatedMarcacoesPorDia() {
    const start = (this.currentPage() - 1) * this.itemsPerPage();
    const end = start + this.itemsPerPage();
    return this.marcacoesPorDia().slice(start, end);
  }

  onPageChange(page: number) {
    this.currentPage.set(page);
  }

  onItemsPerPageChange(items: number) {
    this.itemsPerPage.set(items);
    this.currentPage.set(1);
  }

  formatDateTime(date: Date): string {
    return date.toLocaleString('pt-BR');
  }

  hasManualPoints(): boolean {
    return this.marcacoesPorDia().some(dia =>
      dia.marcacoes.some(m => m.numSerieRelogio === 'MANUAL')
    );
  }

  getTotalManualPoints(): number {
    return this.marcacoesPorDia().reduce((total, dia) => {
      const manualPointsInDay = dia.marcacoes.filter(m => m.numSerieRelogio === 'MANUAL').length;
      return total + manualPointsInDay;
    }, 0);
  }

  hasCancelledPoints(): boolean {
    return this.marcacoesPorDia().some(dia =>
      dia.marcacoes.some(m => m.desconsiderado)
    );
  }

  get totalFuncionariosAnalisados(): number {
    return new Set(this.marcacoesPorDia().map(d => d.matricula)).size;
  }

  get totalFaltasConfirmadas(): number {
    return this.resultadosFaltas().reduce((total, r) => total + r.quantidadeFaltas, 0);
  }

  // ── VR ────────────────────────────────────────────────────────────────────

  calcularNaoAptosVR(): void {
    const todos = this.marcacoesPorDia();
    const maxManual = this.maxPontosManualVR();
    const hoje = new Date();

    const porFuncionario = new Map<string, MarcacaoDia[]>();
    for (const dia of todos) {
      if (!porFuncionario.has(dia.matricula)) porFuncionario.set(dia.matricula, []);
      porFuncionario.get(dia.matricula)!.push(dia);
    }

    const resultados: VRResultado[] = [];

    for (const [matricula, dias] of porFuncionario) {
      const motivos: VRMotivo[] = [];
      const primeiro = dias[0];

      const emp = this.employees().find(e => e.matricula === matricula);

      // Regra 0: em período de experiência
      if (emp?.data_fim_experiencia) {
        const fimExp = new Date(emp.data_fim_experiencia + 'T23:59:59');
        if (hoje <= fimExp) {
          const [y, m, d] = emp.data_fim_experiencia.split('-');
          motivos.push({
            tipo: 'menos_90_dias',
            descricao: `Em período de experiência (até ${d}/${m}/${y})`
          });
        }
      }

      // Regra 1: menos de 90 dias de registro
      if (emp?.data_admissao) {
        const admissao = new Date(emp.data_admissao + 'T12:00:00');
        const diasReg = Math.floor((hoje.getTime() - admissao.getTime()) / 86400000);
        if (diasReg <= 90) {
          motivos.push({
            tipo: 'menos_90_dias',
            descricao: `Menos de 90 dias de registro (${diasReg} dia${diasReg !== 1 ? 's' : ''})`
          });
        }
      }

      for (const dia of dias) {
        const status = this.getStatusRelatorio(dia, matricula);
        const ddmm = dia.getDataFormatada().substring(0, 5);

        // Regra 2: falta
        if (status === 'Falta' || status === 'Falta Confirmada') {
          motivos.push({
            tipo: 'falta',
            descricao: `${status === 'Falta Confirmada' ? 'Falta confirmada' : 'Falta'} dia ${ddmm}`
          });
        }

        // Regra 3: atestado
        if (status === 'Atestado') {
          motivos.push({ tipo: 'atestado', descricao: `Atestado dia ${ddmm}` });
        }

        // Regra 4: atraso confirmado > 10 min
        if (status === 'Atraso' || status === 'Descontar Atraso') {
          const extras = dia.getHorasNormaisEExtras();
          const atrasoMin = extras?.atraso ?? 0;
          if (atrasoMin > 10) {
            const h = Math.floor(atrasoMin / 60);
            const m = atrasoMin % 60;
            const tempo = h > 0 ? `${h}h${String(m).padStart(2, '0')}min` : `${m}min`;
            motivos.push({
              tipo: 'atraso',
              descricao: `Atraso de ${tempo} dia ${ddmm}`
            });
          }
        }
      }

      // Regra 5: apontamentos manuais
      const totalManual = dias.reduce(
        (s, d) => s + d.marcacoes.filter(m => m.numSerieRelogio === 'MANUAL' && !m.desconsiderado).length, 0
      );
      if (totalManual > maxManual) {
        motivos.push({
          tipo: 'pontos_manuais',
          descricao: `${totalManual} apontamento${totalManual !== 1 ? 's' : ''} manual${totalManual !== 1 ? 'is' : ''} no período (máx: ${maxManual})`
        });
      }

      if (motivos.length > 0) {
        resultados.push({
          matricula,
          nome: primeiro.nome,
          empresa: primeiro.empresa || '',
          cargo: primeiro.cargo || '',
          motivos
        });
      }
    }

    resultados.sort((a, b) => a.nome.localeCompare(b.nome));
    this.resultadosVR.set(resultados);
  }

  private vrRows() {
    return this.resultadosVR().map(r => {
      const isExp = r.motivos.some(m => m.tipo === 'menos_90_dias');
      return {
        Matricula: r.matricula,
        Nome: r.nome,
        Empresa: r.empresa,
        Cargo: r.cargo,
        Status: isExp ? 'Periodo de Experiencia' : 'Com Pendencias',
        Motivos: isExp ? 'Periodo de Experiencia' : r.motivos.map(m => m.descricao).join('; ')
      };
    });
  }

  exportarVRCSV(): void {
    const csv = this.convertToCSV(this.vrRows());
    this.downloadFile(csv, `relatorio-vr-${Date.now()}.csv`, 'text/csv');
  }

  async exportarVRExcel(): Promise<void> {
    try {
      const XLSX = await import('xlsx');
      const ws = XLSX.utils.json_to_sheet(this.vrRows());
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Não Aptos VR');
      XLSX.writeFile(wb, `relatorio-vr-${Date.now()}.xlsx`);
    } catch (e) {
      console.error('Erro ao exportar Excel VR:', e);
    }
  }

  async exportarVRPDF(): Promise<void> {
    try {
      const jsPDF = (await import('jspdf')).default;
      const autoTable = (await import('jspdf-autotable')).default;
      const doc = new jsPDF();

      doc.setFontSize(16);
      doc.text('Relatório — Não Aptos para VR', 14, 15);
      doc.setFontSize(10);
      doc.text(`Período: ${this.periodoGerado}`, 14, 23);
      doc.text(
        `Gerado em: ${new Date().toLocaleString('pt-BR')} — ${this.resultadosVR().length} funcionário(s) não apto(s)`,
        14, 29
      );
      if (this.selectedUsers().length > 0) {
        doc.text(`Usuarios: ${this.selectedUsers().join(', ')}`, 14, 34);
      }

      let currentY = this.selectedUsers().length > 0 ? 40 : 35;

      // Seção 1: Experiência
      const exp = this.resultadosVRExperiencia();
      if (exp.length > 0) {
        doc.setFontSize(12);
        doc.setFont('helvetica', 'bold');
        doc.text('Funcionarios em Periodo de Experiencia', 14, currentY);
        currentY += 5;

        const bodyExp = exp.map(r => [
          this.toTitleCase(r.nome),
          r.matricula,
          this.toTitleCase(r.empresa),
          'Periodo de Experiencia'
        ]);

        autoTable(doc, {
          startY: currentY,
          head: [['Nome', 'Matrícula', 'Empresa', 'Status']],
          body: bodyExp,
          theme: 'grid',
          styles: { fontSize: 8, cellPadding: 3 },
          headStyles: { fillColor: [100, 100, 100] },
          columnStyles: { 0: { cellWidth: 55 }, 1: { cellWidth: 22 }, 2: { cellWidth: 35 }, 3: { cellWidth: 'auto' } }
        });
        currentY = (doc as any).lastAutoTable.finalY + 10;
      }

      // Seção 2: Pendências
      const pend = this.resultadosVRPendencias();
      if (pend.length > 0) {
        if (currentY > 250) { doc.addPage(); currentY = 15; }
        doc.setFontSize(12);
        doc.setFont('helvetica', 'bold');
        doc.text('Funcionarios com Pendencias', 14, currentY);
        currentY += 5;

        const bodyPend = pend.map(r => [
          this.toTitleCase(r.nome),
          r.matricula,
          this.toTitleCase(r.empresa),
          r.motivos.map(m => m.descricao).join('\n')
        ]);

        autoTable(doc, {
          startY: currentY,
          head: [['Nome', 'Matrícula', 'Empresa', 'Motivos']],
          body: bodyPend,
          theme: 'grid',
          styles: { fontSize: 8, cellPadding: 3, overflow: 'linebreak' },
          headStyles: { fillColor: [220, 38, 38] },
          columnStyles: { 0: { cellWidth: 55 }, 1: { cellWidth: 22 }, 2: { cellWidth: 35 }, 3: { cellWidth: 'auto' } }
        });
      }

      doc.save(`relatorio-vr-${Date.now()}.pdf`);
    } catch (e) {
      console.error('Erro ao exportar PDF VR:', e);
    }
  }

  motivoClass(tipo: VRMotivo['tipo']): string {
    const map: Record<VRMotivo['tipo'], string> = {
      menos_90_dias: 'motivo-dias',
      falta:         'motivo-falta',
      atestado:      'motivo-atestado',
      atraso:        'motivo-atraso',
      pontos_manuais:'motivo-manual'
    };
    return map[tipo];
  }

  // ── Faltas Confirmadas ────────────────────────────────────────────────────

  calcularFaltasConfirmadas(): void {
    const todos = this.marcacoesPorDia();
    const porFuncionario = new Map<string, MarcacaoDia[]>();
    for (const dia of todos) {
      if (!porFuncionario.has(dia.matricula)) porFuncionario.set(dia.matricula, []);
      porFuncionario.get(dia.matricula)!.push(dia);
    }

    const resultados: FaltaConfirmadaResultado[] = [];

    for (const [matricula, dias] of porFuncionario) {
      const quantidadeFaltas = dias.filter(dia => this.getStatusRelatorio(dia, matricula) === 'Falta Confirmada').length;
      if (quantidadeFaltas === 0) continue;

      const primeiro = dias[0];
      resultados.push({
        matricula,
        nome: primeiro.nome,
        empresa: primeiro.empresa || '',
        cargo: primeiro.cargo || '',
        local: primeiro.local || '',
        quantidadeFaltas
      });
    }

    resultados.sort((a, b) => b.quantidadeFaltas - a.quantidadeFaltas || a.nome.localeCompare(b.nome));
    this.resultadosFaltas.set(resultados);
  }

  private faltasRows() {
    return this.resultadosFaltas().map(r => ({
      Nome: r.nome,
      Matricula: r.matricula,
      Empresa: r.empresa,
      Local: r.local,
      'Faltas Confirmadas': r.quantidadeFaltas
    }));
  }

  exportarFaltasCSV(): void {
    const csv = this.convertToCSV(this.faltasRows());
    this.downloadFile(csv, `relatorio-faltas-confirmadas-${Date.now()}.csv`, 'text/csv');
  }

  async exportarFaltasExcel(): Promise<void> {
    try {
      const XLSX = await import('xlsx');
      const ws = XLSX.utils.json_to_sheet(this.faltasRows());
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Faltas Confirmadas');
      XLSX.writeFile(wb, `relatorio-faltas-confirmadas-${Date.now()}.xlsx`);
    } catch (e) {
      console.error('Erro ao exportar Excel de faltas:', e);
    }
  }

  async exportarFaltasPDF(): Promise<void> {
    try {
      const jsPDF = (await import('jspdf')).default;
      const autoTable = (await import('jspdf-autotable')).default;
      const doc = new jsPDF();

      doc.setFontSize(16);
      doc.text('Relatorio — Faltas Confirmadas', 14, 15);
      doc.setFontSize(10);
      doc.text(`Periodo: ${this.periodoGerado}`, 14, 23);
      doc.text(
        `Gerado em: ${new Date().toLocaleString('pt-BR')} — ${this.resultadosFaltas().length} funcionario(s) com falta confirmada`,
        14, 29
      );
      if (this.selectedUsers().length > 0) {
        doc.text(`Usuarios: ${this.selectedUsers().join(', ')}`, 14, 34);
      }

      const body = this.resultadosFaltas().map(r => [
        this.toTitleCase(r.nome),
        r.matricula,
        this.toTitleCase(r.empresa),
        this.toTitleCase(r.local),
        String(r.quantidadeFaltas)
      ]);

      autoTable(doc, {
        startY: this.selectedUsers().length > 0 ? 40 : 35,
        head: [['Nome', 'Matricula', 'Empresa', 'Local', 'Faltas']],
        body,
        theme: 'grid',
        styles: { fontSize: 9, cellPadding: 3 },
        headStyles: { fillColor: [220, 38, 38] },
        columnStyles: {
          0: { cellWidth: 55 },
          1: { cellWidth: 22 },
          2: { cellWidth: 35 },
          3: { cellWidth: 35 },
          4: { cellWidth: 30, halign: 'center' }
        }
      });

      doc.save(`relatorio-faltas-confirmadas-${Date.now()}.pdf`);
    } catch (e) {
      console.error('Erro ao exportar PDF de faltas:', e);
    }
  }

  exportarCSV() {
    const data = this.prepareExportData();
    const csv = this.convertToCSV(data);

    const date = new Date().getDate();
    const time = new Date().getTime();

    this.downloadFile(csv, `relatorio-marcacoes-${date}-${time}.csv`, 'text/csv');
  }

  async exportarExcel() {
    try {
      const XLSX = await import('xlsx');
      const data = this.prepareExportData();

      const date = new Date().getDate();
      const time = new Date().getTime();

      const ws = XLSX.utils.json_to_sheet(data);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Marcações');
      XLSX.writeFile(wb, `relatorio-marcacoes-${date}-${time}.xlsx`);
    } catch (error) {
      console.error('Erro ao exportar Excel:', error);
      alert('Erro ao exportar Excel. Instale as dependências: npm install xlsx');
    }
  }

  async exportarPDF(): Promise<void> {
    try {
      const jsPDF = (await import('jspdf')).default;
      const autoTable = (await import('jspdf-autotable')).default;
      const doc = new jsPDF();

      const periodo = this.periodoGerado;
      const geradoEm = new Date().toLocaleString('pt-BR');
      const funcionarios = this.buildFuncionariosParaPDF();

      if (this.incluirResumoNoPDF()) {
        this.pdfPaginaResumo(doc, autoTable, funcionarios, periodo, geradoEm);
      }

      for (let i = 0; i < funcionarios.length; i++) {
        if (i > 0 || this.incluirResumoNoPDF()) doc.addPage();
        this.pdfPaginaFuncionario(doc, autoTable, funcionarios[i], periodo);
      }

      doc.save(`relatorio-marcacoes-${Date.now()}.pdf`);
    } catch (error) {
      console.error('Erro ao exportar PDF:', error);
      alert('Erro ao exportar PDF.');
    }
  }

  async exportarUsuarioPDF(): Promise<void> {
    try {
      const jsPDF = (await import('jspdf')).default;
      const autoTable = (await import('jspdf-autotable')).default;
      const doc = new jsPDF();

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(16);
      doc.text('Relatorio de Acoes por Usuario', 14, 15);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(107, 114, 128);
      doc.text(`Periodo: ${this.periodoGerado}`, 14, 23);
      doc.text(`Usuarios: ${this.selectedUsers().join(', ')}`.substring(0, 140), 14, 28);
      doc.text(
        `Gerado em: ${new Date().toLocaleString('pt-BR')}  |  ${this.diasAgrupadosUsuario().length} dia(s)  |  ${this.acoesUsuario().length} acao(oes)`,
        14, 33
      );
      doc.setTextColor(0, 0, 0);

      let currentY = 41;

      for (const grupo of this.diasAgrupadosUsuario()) {
        if (currentY > 248) {
          doc.addPage();
          currentY = 18;
        }

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(11);
        doc.setTextColor(30, 64, 175);
        doc.text(`${grupo.dataFormatada} - ${grupo.diaSemana}`, 14, currentY);
        doc.setTextColor(0, 0, 0);
        currentY += 4;

        const body = grupo.dias.map(dia => [
          dia.matricula,
          this.toTitleCase(dia.nome),
          this.formatarMarcacoesDia(dia).map(m => m.label).join(' '),
          dia.getHorasTrabalhadas(),
          this.getStatusRelatorio(dia, dia.matricula),
          formatarComentarios(dia.comentarios),
          this.getAcoesDoDia(dia).map(a => {
            const horaAcao = this.formatarHoraAcao(a.timestamp);
            return `${a.usuario}: ${a.descricao}${horaAcao ? ` (${horaAcao})` : ''}`;
          }).join('\n')
        ]);

        autoTable(doc, {
          startY: currentY,
          head: [['Matricula', 'Nome', 'Marcacoes', 'Horas', 'Status', 'Comentarios', 'Acoes do Usuario']],
          body,
          theme: 'grid',
          styles: { fontSize: 7.5, cellPadding: [1.5, 2.5], overflow: 'linebreak' },
          headStyles: { fillColor: [80, 80, 80], textColor: [255, 255, 255], fontStyle: 'bold' },
          columnStyles: {
            0: { cellWidth: 17 },
            1: { cellWidth: 36 },
            2: { cellWidth: 30 },
            3: { cellWidth: 13, halign: 'center' },
            4: { cellWidth: 22, halign: 'center' },
            5: { cellWidth: 30 },
            6: { cellWidth: 34 }
          },
          didParseCell: (data: any) => {
            if (data.section !== 'body') return;
            if (data.column.index === 4) {
              const cor = this.pdfStatusColor(data.cell.raw);
              if (cor) {
                data.cell.styles.textColor = cor.text;
                data.cell.styles.fontStyle = 'bold';
              }
            }
          }
        });

        currentY = (doc as any).lastAutoTable.finalY + 10;
      }

      doc.save(`relatorio-acoes-usuario-${Date.now()}.pdf`);
    } catch (error) {
      console.error('Erro ao exportar PDF de ações por usuário:', error);
      alert('Erro ao exportar PDF.');
    }
  }

  private prepareExportData() {
    // Flatten data for CSV/Excel: One row per day per employee
    const flatData: any[] = [];

    const porData = this.tipoRelatorio() === 'usuario';

    // No relatório por usuário, agrupa por data; nos demais, por funcionário.
    const sortedData = [...this.marcacoesPorDia()].sort((a, b) => {
      const dateCompare = DateHelper.toIsoDate(a.data).localeCompare(DateHelper.toIsoDate(b.data));
      const nameCompare = a.nome.localeCompare(b.nome);

      if (porData) {
        return dateCompare !== 0 ? dateCompare : nameCompare;
      }

      if (nameCompare !== 0) return nameCompare;
      return dateCompare;
    });

    sortedData.forEach(dia => {
      flatData.push({
        Matricula: dia.matricula,
        Nome: dia.nome,
        Empresa: dia.empresa || 'Não encontrado',
        Cargo: dia.cargo || '',
        Local: dia.local || '',
        Data: dia.getDataFormatada(),
        DiaSemana: dia.getDiaSemana(),
        Marcacoes: dia.marcacoes.map(m => {
          let hora = this.formatHora(m.dataMarcacao);
          if (m.numSerieRelogio === 'MANUAL') hora = `${hora}*`;
          if (m.desconsiderado) hora = `[${hora}]`;
          return hora;
        }).join(', '),
        HorasTrabalhadas: dia.getHorasTrabalhadas(),
        Status: this.getStatusRelatorio(dia, dia.matricula),
        Comentarios: formatarComentarios(dia.comentarios),
        ...(porData ? {
          AcoesUsuario: this.getAcoesDoDia(dia).map(a => {
            const horaAcao = this.formatarHoraAcao(a.timestamp);
            return `${a.usuario}: ${a.descricao}${horaAcao ? ` (${horaAcao})` : ''}`;
          }).join(' | ')
        } : {})
      });
    });

    return flatData;
  }

  private convertToCSV(data: any[]): string {
    if (data.length === 0) return '';

    const headers = Object.keys(data[0]);
    const csvRows = [
      headers.join(','),
      ...data.map(row =>
        headers.map(header => {
          const value = row[header];
          // Escape commas and quotes
          const escaped = String(value).replace(/"/g, '""');
          return `"${escaped}"`;
        }).join(',')
      )
    ];

    return csvRows.join('\n');
  }

  private toTitleCase(value: string): string {
    if (!value) return '';
    const exceptions = ['da', 'de', 'do', 'das', 'dos', 'e'];
    return value.toLowerCase().split(' ').map((word, i) => {
      if (i !== 0 && exceptions.includes(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1);
    }).join(' ');
  }

  private toSentenceCase(value: string): string {
    if (!value) return '';
    const lower = value.toLowerCase();
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  }

  private downloadFile(content: string, filename: string, type: string) {
    const blob = new Blob([content], { type });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    window.URL.revokeObjectURL(url);
  }

  // ── PDF helpers ───────────────────────────────────────────────────────────

  private formatHora(date: Date): string {
    return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
  }

  /**
   * Formata as marcações do dia para o PDF: HH:MM, com '*' para pontos manuais.
   * Pontos desconsiderados são sinalizados pela flag `desconsiderado` (o PDF
   * os desenha riscados e em cinza).
   */
  formatarMarcacoesDia(dia: MarcacaoDia) {
    return (dia.marcacoes || []).map(m => {
      const hora = this.formatHora(m.dataMarcacao);
      const manual = m.numSerieRelogio === 'MANUAL';
      const desconsiderado = !!m.desconsiderado;
      return { hora, manual, desconsiderado, label: `${hora}${manual ? '*' : ''}` };
    });
  }

  private buildFuncionariosParaPDF(): FuncParaPDF[] {
    const agrupado = this.marcacoesPorDia().reduce((acc, dia) => {
      if (!acc[dia.matricula]) {
        acc[dia.matricula] = { matricula: dia.matricula, nome: dia.nome, cargo: dia.cargo || '', empresa: dia.empresa || '', dias: [] };
      }
      acc[dia.matricula].dias.push(dia);
      return acc;
    }, {} as Record<string, FuncParaPDF>);

    return Object.values(agrupado)
      .sort((a, b) => a.nome.localeCompare(b.nome))
      .map(f => ({ ...f, dias: [...f.dias].sort((a, b) => DateHelper.toIsoDate(a.data).localeCompare(DateHelper.toIsoDate(b.data))) }));
  }

  private pdfContarStatus(dias: MarcacaoDia[]) {
    const c = { ok: 0, corrigido: 0, incompleto: 0, falta: 0, faltaConfirmada: 0, atraso: 0, atrasoConfirmado: 0, ausencia: 0, outros: 0 };
    const ausencias = new Set(['Folga', 'Ferias', 'Férias', 'Afastado', 'Atestado', 'Suspensao', 'BH', 'BH do Atraso', 'Licença Maternidade/ Paternidade', 'Licença Nojo', 'Licença Casamento']);
    for (const dia of dias) {
      const s = dia.getStatus();
      if      (s === 'Ok')                c.ok++;
      else if (s === 'Corrigido')         c.corrigido++;
      else if (s === 'Incompleto')        c.incompleto++;
      else if (s === 'Falta')             c.falta++;
      else if (s === 'Falta Confirmada')  c.faltaConfirmada++;
      else if (s === 'Atraso')            c.atraso++;
      else if (s === 'Descontar Atraso') c.atrasoConfirmado++;
      else if (ausencias.has(s))          c.ausencia++;
      else                                c.outros++;
    }
    return c;
  }

  private pdfStatusColor(status: string): { bg: [number, number, number]; text: [number, number, number] } | null {
    const mapa: Record<string, { bg: [number, number, number]; text: [number, number, number] }> = {
      'Ok':                { bg: [209, 250, 229], text: [6,   95,  70]  },
      'Corrigido':         { bg: [209, 250, 229], text: [6,   95,  70]  },
      'Falta':             { bg: [254, 226, 226], text: [153, 27,  27]  },
      'Falta Confirmada':  { bg: [254, 226, 226], text: [153, 27,  27]  },
      'Atraso':            { bg: [254, 243, 199], text: [146, 64,  14]  },
      'Descontar Atraso':  { bg: [254, 243, 199], text: [146, 64,  14]  },
      'Incompleto':        { bg: [254, 243, 199], text: [146, 64,  14]  },
      'Pendente':          { bg: [243, 244, 246], text: [55,  65,  81]  },
      'Em andamento':      { bg: [219, 234, 254], text: [30,  64,  175] },
      'Folga':             { bg: [243, 244, 246], text: [55,  65,  81]  },
      'Ferias':            { bg: [219, 234, 254], text: [30,  64,  175] },
      'Férias':            { bg: [219, 234, 254], text: [30,  64,  175] },
      'Atestado':          { bg: [237, 233, 254], text: [91,  33,  182] },
      'Afastado':          { bg: [237, 233, 254], text: [91,  33,  182] },
      'BH':                { bg: [204, 251, 241], text: [15,  118, 110] },
      'BH do Atraso':      { bg: [204, 251, 241], text: [15,  118, 110] },
      'Suspensao':         { bg: [237, 233, 254], text: [91,  33,  182] },
      'Licença Maternidade/ Paternidade': { bg: [250, 232, 255], text: [112, 26,  117] },
      'Licença Nojo':      { bg: [241, 245, 249], text: [15,  23,  42]  },
      'Licença Casamento': { bg: [255, 228, 230], text: [136, 19,  55]  },
    };
    return mapa[status] ?? null;
  }

  private pdfPaginaResumo(doc: any, autoTable: any, funcionarios: FuncParaPDF[], periodo: string, geradoEm: string): void {
    const COR_LARANJA: [number, number, number] = [249, 115, 22];
    const COR_CINZA: [number, number, number]   = [107, 114, 128];

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(18);
    doc.text('Relatorio de Marcacoes', 14, 18);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(COR_CINZA[0], COR_CINZA[1], COR_CINZA[2]);
    doc.text(`Periodo: ${periodo}`, 14, 27);
    const usuariosResumo = this.selectedUsers().length > 0 ? `  |  Usuarios: ${this.selectedUsers().join(', ')}` : '';
    doc.text(`Gerado em: ${geradoEm}  |  ${funcionarios.length} funcionario(s)${usuariosResumo}`.substring(0, 150), 14, 33);
    doc.setTextColor(0, 0, 0);

    doc.setDrawColor(229, 231, 235);
    doc.setLineWidth(0.5);
    doc.line(14, 38, 196, 38);

    const todos = funcionarios.flatMap(f => f.dias);
    const c = this.pdfContarStatus(todos);
    const totalPend = c.falta + c.atraso + c.incompleto;

    const statusRows: [string, number][] = [
      ['Funcionarios analisados',         funcionarios.length],
      ['Dias totais no periodo',           todos.length],
      ['Ok / Corrigido',                   c.ok + c.corrigido],
      ['Incompleto',                       c.incompleto],
      ['Atraso (sem confirmacao)',         c.atraso],
      ['Descontar Atraso',                c.atrasoConfirmado],
      ['Falta (sem confirmacao)',          c.falta],
      ['Falta Confirmada',                c.faltaConfirmada],
      ['Folga / Ferias / Afastamento / BH', c.ausencia],
    ];

    autoTable(doc, {
      startY: 43,
      body: statusRows.map(([label, val]) => [label, String(val)]),
      theme: 'plain',
      styles: { fontSize: 9, cellPadding: [1.5, 3] },
      columnStyles: {
        0: { cellWidth: 120 },
        1: { cellWidth: 30, halign: 'right', fontStyle: 'bold' }
      },
      didParseCell: (data: any) => {
        if (data.section !== 'body') return;
        const [label, val] = statusRows[data.row.index] ?? ['', 0];
        const isPending = (label.includes('Incompleto') || label.includes('sem confirmacao')) && val > 0;
        if (isPending) {
          data.cell.styles.textColor = [153, 27, 27];
          if (data.column.index === 1) data.cell.styles.fontStyle = 'bold';
        }
      }
    });

    // Pendências linha de resumo simples (sem bloco colorido)
    const summaryY = (doc as any).lastAutoTable.finalY + 6;
    const pendColor: [number, number, number] = totalPend > 0 ? [153, 27, 27] : [6, 95, 70];

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(pendColor[0], pendColor[1], pendColor[2]);
    const detalhe = `Pendencias: ${totalPend}  (${c.falta} falta(s), ${c.atraso} atraso(s), ${c.incompleto} incompleto(s))`;
    doc.text(detalhe, 14, summaryY);
    doc.setTextColor(0, 0, 0);

    if (totalPend === 0) return;

    const listY = summaryY + 10;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.text('Funcionarios com Pendencias', 14, listY);

    const pendRows = funcionarios.flatMap(f => {
      const faltas      = f.dias.filter(d => d.getStatus() === 'Falta').length;
      const atrasos     = f.dias.filter(d => d.getStatus() === 'Atraso').length;
      const incompletos = f.dias.filter(d => d.getStatus() === 'Incompleto').length;
      if (faltas + atrasos + incompletos === 0) return [];
      const partes: string[] = [];
      if (faltas > 0)      partes.push(`${faltas} falta${faltas > 1 ? 's' : ''}`);
      if (atrasos > 0)     partes.push(`${atrasos} atraso${atrasos > 1 ? 's' : ''}`);
      if (incompletos > 0) partes.push(`${incompletos} incompleto${incompletos > 1 ? 's' : ''}`);
      return [[this.toTitleCase(f.nome), f.matricula, f.empresa ? this.toTitleCase(f.empresa) : '', partes.join(', ')]];
    });

    autoTable(doc, {
      startY: listY + 4,
      head: [['Nome', 'Matricula', 'Empresa', 'Pendencias']],
      body: pendRows,
      theme: 'grid',
      styles: { fontSize: 8, cellPadding: [1.5, 3] },
      headStyles: { fillColor: [80, 80, 80], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: {
        0: { cellWidth: 70 },
        1: { cellWidth: 22 },
        2: { cellWidth: 55 },
        3: { cellWidth: 'auto' }
      }
    });
  }

  private pdfPaginaFuncionario(doc: any, autoTable: any, func: FuncParaPDF, periodo: string): void {
    const COR_LARANJA: [number, number, number] = [249, 115, 22];

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(14);
    doc.text(this.toTitleCase(func.nome), 14, 16);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(107, 114, 128);
    const metaLine = [`Matricula: ${func.matricula}`, ...(func.empresa ? [this.toTitleCase(func.empresa)] : []), ...(func.cargo ? [this.toSentenceCase(func.cargo)] : [])];
    doc.text(metaLine.join('  |  '), 14, 23);
    const temFiltroUsuario = this.selectedUsers().length > 0;
    doc.text(`Periodo: ${periodo}`, 14, 29);
    if (temFiltroUsuario) {
      doc.text(`Usuarios: ${this.selectedUsers().join(', ')}`.substring(0, 120), 14, 34);
    }
    doc.setTextColor(0, 0, 0);

    const linhaY = temFiltroUsuario ? 38 : 34;
    doc.setDrawColor(229, 231, 235);
    doc.setLineWidth(0.5);
    doc.line(14, linhaY, 196, linhaY);

    // Build row metadata — hora in HH:MM, flag manual and desconsiderado
    const rowsMeta = func.dias.map(dia => this.formatarMarcacoesDia(dia));

    const tableBody = func.dias.map((dia, i) => {
      const linha = [
        dia.getDataFormatada(),
        dia.getDiaSemana().substring(0, 3),
        // Separador simples: o jsPDF colapsa espaços múltiplos ao quebrar o texto
        // da célula, então usar '  ' aqui faria os pontos redesenhados ficarem
        // deslocados em relação ao texto original.
        rowsMeta[i].map(m => m.label).join(' '),
        dia.getHorasTrabalhadas(),
        this.getStatusRelatorio(dia, func.matricula),
        formatarComentarios(dia.comentarios)
      ];
      if (temFiltroUsuario) {
        linha.push(this.getAcoesDoDia(dia).map(a => {
          const horaAcao = this.formatarHoraAcao(a.timestamp);
          return `${a.usuario}: ${a.descricao}${horaAcao ? ` (${horaAcao})` : ''}`;
        }).join('\n'));
      }
      return linha;
    });

    autoTable(doc, {
      startY: linhaY + 4,
      head: [temFiltroUsuario
        ? ['Data', 'Dia', 'Marcacoes', 'Horas', 'Status', 'Comentarios', 'Acoes do Usuario']
        : ['Data', 'Dia', 'Marcacoes', 'Horas', 'Status', 'Comentarios']],
      body: tableBody,
      theme: 'grid',
      styles: { fontSize: 8, cellPadding: [1.5, 3], overflow: 'linebreak' },
      headStyles: { fillColor: [80, 80, 80], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: temFiltroUsuario
        ? {
            0: { cellWidth: 16 },
            1: { cellWidth: 10 },
            2: { cellWidth: 40 },
            3: { cellWidth: 14, halign: 'center' },
            4: { cellWidth: 21, halign: 'center' },
            5: { cellWidth: 38 },
            6: { cellWidth: 43 }
          }
        : {
            0: { cellWidth: 20 },
            1: { cellWidth: 12 },
            2: { cellWidth: 60 },
            3: { cellWidth: 16, halign: 'center' },
            4: { cellWidth: 26, halign: 'center' },
            5: { cellWidth: 48 }
          },
      didParseCell: (data: any) => {
        if (data.section !== 'body') return;
        // Status column: only color the text, no background fill
        if (data.column.index === 4) {
          const cor = this.pdfStatusColor(data.cell.raw);
          if (cor) {
            data.cell.styles.textColor = cor.text;
            data.cell.styles.fontStyle = 'bold';
          }
        }
      },
      didDrawCell: (data: any) => {
        if (data.section !== 'body' || data.column.index !== 2) return;
        const meta = rowsMeta[data.row.index];
        if (!meta?.some(m => m.desconsiderado)) return;

        const cell = data.cell;
        const fz = 8;
        const scale = doc.internal.scaleFactor || 2.834645669;
        const fontSizeMm = fz / scale;
        const lineHeight = fontSizeMm * 1.15;
        const corCinza: [number, number, number] = [156, 163, 175];

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(fz);

        // Replica a disposição usada pelo autoTable: o texto é quebrado em
        // linhas com espaço simples entre os pontos e a primeira linha é
        // desenhada a partir da baseline calculada pelo autoTableText
        // (y + fontSize * (2 - 1.15)), e não do topo da célula.
        const textPos = cell.getTextPos();
        const maxWidth = Math.ceil(cell.width - cell.padding('left') - cell.padding('right'));
        const labels = meta.map(m => m.label);
        const lines: string[] = doc.splitTextToSize(labels.join(' '), maxWidth);
        const spaceW = doc.getTextWidth(' ');
        const firstBaselineY = textPos.y + fontSizeMm * (2 - 1.15);

        let labelIndex = 0;
        lines.forEach((line, lineIndex) => {
          const baseY = firstBaselineY + lineIndex * lineHeight;
          const tokens = line.split(' ').filter((t: string) => t.length > 0);
          let curX = textPos.x;

          tokens.forEach(token => {
            const m = meta[labelIndex] ?? meta.find(item => item.label === token);
            labelIndex++;
            const w = doc.getTextWidth(token);

            if (m?.desconsiderado) {
              // Redesenha o texto em cinza muted por cima do texto do autoTable
              doc.setTextColor(corCinza[0], corCinza[1], corCinza[2]);
              doc.text(token, curX, baseY);

              // Risco cortando o texto (não sublinhado)
              doc.setDrawColor(corCinza[0], corCinza[1], corCinza[2]);
              doc.setLineWidth(0.35);
              const strikeY = baseY - fontSizeMm * 0.3;
              doc.line(curX, strikeY, curX + w, strikeY);
            }

            curX += w + spaceW;
          });
        });

        doc.setTextColor(0, 0, 0);
        doc.setDrawColor(0, 0, 0);
      }
    });

    // Legend
    const finalY = (doc as any).lastAutoTable.finalY;
    const hasManual    = func.dias.some(d => d.marcacoes.some(m => m.numSerieRelogio === 'MANUAL' && !m.desconsiderado));
    const hasCancelled = func.dias.some(d => d.marcacoes.some(m => m.desconsiderado));

    if (hasManual || hasCancelled) {
      doc.setFontSize(7);
      doc.setTextColor(107, 114, 128);
      let ly = finalY + 6;
      if (hasManual)    { doc.text('* Ponto inserido manualmente no sistema', 14, ly); ly += 4; }
      if (hasCancelled)   doc.text('Marcações riscadas e em cinza foram desconsideradas/canceladas', 14, ly);
      doc.setTextColor(0, 0, 0);
    }
  }

  public getStatusRelatorio(dia: MarcacaoDia, matricula: string): string {
    const status = dia.getStatus();
    const emp = this.employees().find(e => e.matricula === matricula);
    if (emp?.data_admissao && DateHelper.toIsoDate(dia.data) < DateHelper.toIsoDate(emp.data_admissao)) {
      if (status === 'Falta' || status === 'Falta Confirmada') return '--';
    }
    return status;
  }
}
