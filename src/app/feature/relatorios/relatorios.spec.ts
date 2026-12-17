import { ComponentFixture, TestBed } from '@angular/core/testing';
import { importProvidersFrom } from '@angular/core';
import {
  LucideAngularModule,
  Activity,
  AlertCircle,
  Calendar,
  CalendarX,
  Check,
  CheckCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Download,
  FileCode,
  FileSpreadsheet,
  FileText,
  History,
  Inbox,
  Search,
  User,
  UserCheck,
  Users,
  Utensils,
  X,
} from 'lucide-angular';
import { vi } from 'vitest';
import { Relatorios } from './relatorios';
import { MarcacaoApiService } from '../../core/services/marcacao-api/marcacao-api.service';
import { EmployeeService } from '../../core/services/employee/employee.service';
import { RelogioService } from '../../core/services/relogio/relogio.service';
import { MarcacaoService } from '../../core/services/marcacao/marcacao.service';
import { ToastService } from '../../core/services/toast/toast.service';
import { AdmUnitService } from '../../core/services/admUnits/adm-unit.service';
import { AuditLogService } from '../../core/services/audit-log/audit-log.service';
import { AuthService } from '../../core/services/auth/auth.service';
import { Marcacao } from '../../models/marcacao/marcacao';
import { MarcacaoDia } from '../../models/marcacaoDia/marcacao-dia';

function mockDia(matricula: string, nome: string, data: string, evento?: string): MarcacaoDia {
  const dia = new MarcacaoDia(1, '123', matricula, nome, data, [], 'Empresa Teste', true, undefined, 'Local Teste', 'Cargo');
  if (evento) dia.evento = evento;
  return dia;
}

describe('Relatorios', () => {
  let component: Relatorios;
  let fixture: ComponentFixture<Relatorios>;

  beforeEach(async () => {
    const marcacaoApiService = {
      getAllMarcacoes: vi.fn().mockResolvedValue([] as Marcacao[]),
      getMarcacoesByRelogio: vi.fn().mockResolvedValue([] as Marcacao[]),
      getMarcacoesByEmployee: vi.fn().mockResolvedValue([] as Marcacao[]),
    };
    const employeeService = { getAllEmployees: vi.fn().mockResolvedValue([]) };
    const relogioService = { updateRelogios: vi.fn().mockResolvedValue([]) };
    const marcacaoService = { formatarMarcacoesPorDia: vi.fn().mockResolvedValue([] as MarcacaoDia[]) };
    const toastService = { warning: vi.fn() };
    const admUnitService = { getUnits: vi.fn().mockResolvedValue([]) };
    const auditLogService = { getAcoesPorUsuario: vi.fn().mockResolvedValue([]) };
    const authService = { getAdminUsers: vi.fn().mockResolvedValue([]) };

    await TestBed.configureTestingModule({
      imports: [Relatorios],
      providers: [
        { provide: MarcacaoApiService, useValue: marcacaoApiService },
        { provide: EmployeeService, useValue: employeeService },
        { provide: RelogioService, useValue: relogioService },
        { provide: MarcacaoService, useValue: marcacaoService },
        { provide: ToastService, useValue: toastService },
        { provide: AdmUnitService, useValue: admUnitService },
        { provide: AuditLogService, useValue: auditLogService },
        { provide: AuthService, useValue: authService },
        importProvidersFrom(LucideAngularModule.pick({
          Activity,
          AlertCircle,
          Calendar,
          CalendarX,
          Check,
          CheckCircle,
          ChevronDown,
          ChevronLeft,
          ChevronRight,
          ChevronUp,
          Clock,
          Download,
          FileCode,
          FileSpreadsheet,
          FileText,
          History,
          Inbox,
          Search,
          User,
          UserCheck,
          Users,
          Utensils,
          X,
        } as any))
      ]
    }).compileComponents();

    fixture = TestBed.createComponent(Relatorios);
    component = fixture.componentInstance;
    component.tipoRelatorio.set('faltas');
    component.dataInicio.set('2026-08-01');
    component.dataFim.set('2026-08-10');
    fixture.detectChanges();
  });

  it('deve criar', () => {
    expect(component).toBeTruthy();
  });

  it('calcula faltas confirmadas por funcionario', () => {
    const dias = [
      mockDia('1', 'Joao Silva', '2026-08-01', 'Falta Confirmada'),
      mockDia('1', 'Joao Silva', '2026-08-02', 'Falta Confirmada'),
      mockDia('1', 'Joao Silva', '2026-08-03', 'Ok'),
      mockDia('2', 'Maria Souza', '2026-08-01', 'Falta Confirmada'),
      mockDia('2', 'Maria Souza', '2026-08-02', 'Ok'),
    ];
    component.marcacoesPorDia.set(dias);

    component.calcularFaltasConfirmadas();

    const r = component.resultadosFaltas();
    expect(r.length).toBe(2);
    expect(r[0].matricula).toBe('1');
    expect(r[0].quantidadeFaltas).toBe(2);
    expect(r[1].matricula).toBe('2');
    expect(r[1].quantidadeFaltas).toBe(1);
  });

  it('renderiza a tabela de faltas apos gerar relatorio', async () => {
    const marcacaoService = TestBed.inject(MarcacaoService) as unknown as {
      formatarMarcacoesPorDia: ReturnType<typeof vi.fn>;
    };
    marcacaoService.formatarMarcacoesPorDia.mockResolvedValue([
      mockDia('1', 'Joao Silva', '2026-08-01', 'Falta Confirmada'),
      mockDia('2', 'Maria Souza', '2026-08-01', 'Falta Confirmada'),
    ]);

    await component.gerarRelatorio();
    fixture.detectChanges();

    expect(component.hasGenerated()).toBe(true);
    expect(component.resultadosFaltas().length).toBe(2);

    const table = fixture.nativeElement.querySelector('table');
    const rows = table ? table.querySelectorAll('tbody tr') : [];
    expect(rows.length).toBe(2);
    expect(fixture.nativeElement.textContent).toContain('Joao Silva');
  });

  it('filtra somente os dias em que o usuario selecionado teve acoes', async () => {
    const marcacaoService = TestBed.inject(MarcacaoService) as unknown as {
      formatarMarcacoesPorDia: ReturnType<typeof vi.fn>;
    };
    const auditLogService = TestBed.inject(AuditLogService) as unknown as {
      getAcoesPorUsuario: ReturnType<typeof vi.fn>;
    };

    marcacaoService.formatarMarcacoesPorDia.mockResolvedValue([
      mockDia('1', 'Joao Silva', '2026-08-01', 'Ok'),
      mockDia('1', 'Joao Silva', '2026-08-02', 'Ok'),
      mockDia('2', 'Maria Souza', '2026-08-01', 'Ok'),
    ]);
    auditLogService.getAcoesPorUsuario.mockResolvedValue([
      {
        id: 1,
        usuario: 'pedro paulino',
        acao: 'CREATE',
        tabela: 'ponto_manual',
        registro_id: 10,
        matricula_funcionario: '1',
        nome_funcionario: 'Joao Silva',
        data_marcacao: '2026-08-01',
        dados_antigos: null,
        dados_novos: { matricula: '1', data: '2026-08-01', hora: '07:00:00' },
        timestamp: '2026-08-01 07:05:00'
      }
    ]);

    component.tipoRelatorio.set('usuario');
    component.dataInicio.set('2026-08-01');
    component.dataFim.set('2026-08-10');
    component.selectedUsers.set(['pedro paulino']);
    await component.gerarRelatorio();

    expect(auditLogService.getAcoesPorUsuario).toHaveBeenCalledWith({
      dataInicio: '2026-08-01',
      dataFim: '2026-08-10',
      usuarios: ['pedro paulino']
    });
    expect(component.marcacoesPorDia().length).toBe(1);
    expect(component.marcacoesPorDia()[0].nome).toBe('Joao Silva');
    expect(component.acoesUsuario().length).toBe(1);
    expect(component.acoesUsuario()[0].descricao).toBe('Inseriu ponto 07:00');
  });

  it('agrupa o relatorio de usuario por data e exige usuario selecionado', async () => {
    const toastService = TestBed.inject(ToastService) as unknown as { warning: ReturnType<typeof vi.fn> };
    const marcacaoService = TestBed.inject(MarcacaoService) as unknown as {
      formatarMarcacoesPorDia: ReturnType<typeof vi.fn>;
    };
    const auditLogService = TestBed.inject(AuditLogService) as unknown as {
      getAcoesPorUsuario: ReturnType<typeof vi.fn>;
    };

    component.tipoRelatorio.set('usuario');
    component.dataInicio.set('2026-08-01');
    component.dataFim.set('2026-08-10');
    await component.gerarRelatorio();
    expect(toastService.warning).toHaveBeenCalled();
    expect(component.hasGenerated()).toBe(false);

    marcacaoService.formatarMarcacoesPorDia.mockResolvedValue([
      mockDia('1', 'Joao Silva', '2026-08-02', 'Ok'),
      mockDia('2', 'Maria Souza', '2026-08-01', 'Ok'),
      mockDia('1', 'Joao Silva', '2026-08-01', 'Ok'),
    ]);
    auditLogService.getAcoesPorUsuario.mockResolvedValue([
      {
        id: 1,
        usuario: 'pedro paulino',
        acao: 'CREATE',
        tabela: 'ponto_manual',
        registro_id: 10,
        matricula_funcionario: '1',
        data_marcacao: '2026-08-01',
        dados_antigos: null,
        dados_novos: { matricula: '1', data: '2026-08-01', hora: '07:00:00' },
        timestamp: '2026-08-01 07:05:00'
      },
      {
        id: 2,
        usuario: 'pedro paulino',
        acao: 'CREATE',
        tabela: 'comentario_dia',
        registro_id: 11,
        matricula_funcionario: '2',
        data_marcacao: '2026-08-01',
        dados_antigos: null,
        dados_novos: { matricula: '2', data: '2026-08-01', comentario: 'Atestado' },
        timestamp: '2026-08-01 08:00:00'
      },
    ]);
    component.selectedUsers.set(['pedro paulino']);
    await component.gerarRelatorio();

    const grupos = component.diasAgrupadosUsuario();
    expect(grupos.length).toBe(1);
    expect(grupos[0].dataIso).toBe('2026-08-01');
    expect(grupos[0].dias.map(d => d.nome)).toEqual(['Joao Silva', 'Maria Souza']);
  });
});
