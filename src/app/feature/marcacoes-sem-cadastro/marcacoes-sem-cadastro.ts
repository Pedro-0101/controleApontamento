import { Component, inject, OnInit, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { LucideAngularModule } from 'lucide-angular';
import {
  MarcacaoSemCadastroPonto,
  MarcacoesSemCadastroItem,
  MarcacoesSemCadastroResultado,
  MarcacoesSemCadastroService,
} from '../../core/services/marcacoes-sem-cadastro/marcacoes-sem-cadastro.service';
import { Pagination } from '../../shared/pagination/pagination';
import { ToastService } from '../../core/services/toast/toast.service';
import { AuthService } from '../../core/services/auth/auth.service';

@Component({
  selector: 'app-marcacoes-sem-cadastro',
  standalone: true,
  imports: [CommonModule, FormsModule, LucideAngularModule, Pagination],
  templateUrl: './marcacoes-sem-cadastro.html',
  styleUrl: './marcacoes-sem-cadastro.css',
})
export class MarcacoesSemCadastro implements OnInit {
  private service = inject(MarcacoesSemCadastroService);
  private toast = inject(ToastService);
  private auth = inject(AuthService);

  resultado = signal<MarcacoesSemCadastroResultado | null>(null);
  carregando = signal(false);
  exportando = signal(false);
  erro = signal<string | null>(null);

  dataInicio = signal(this.isoDiasAtras(30));
  dataFim = signal(this.isoHoje());
  provedor = signal('');
  busca = signal('');
  pagina = signal(1);
  porPagina = signal(20);

  provedores = [
    { valor: '', label: 'Todos os provedores' },
    { valor: 'exata', label: 'ExataWeb' },
    { valor: 'pontocertificado', label: 'Ponto Certificado' },
  ];

  modalAberto = signal(false);
  itemSelecionado = signal<MarcacoesSemCadastroItem | null>(null);
  pontos = signal<MarcacaoSemCadastroPonto[]>([]);
  carregandoPontos = signal(false);
  matriculaDestino = signal('');
  reatribuindo = signal(false);

  ngOnInit() {
    this.carregar(1);
  }

  async carregar(pagina = this.pagina()) {
    this.carregando.set(true);
    this.erro.set(null);
    try {
      const resultado = await this.service.listar(this.filtros(pagina));
      this.resultado.set(resultado);
      this.pagina.set(resultado.paginacao.pagina);
      this.porPagina.set(resultado.paginacao.porPagina);
    } catch (error: any) {
      this.erro.set(error?.error?.error || 'Erro ao carregar as marcações sem cadastro');
    } finally {
      this.carregando.set(false);
    }
  }

  aplicarFiltros() {
    this.carregar(1);
  }

  limparFiltros() {
    this.dataInicio.set(this.isoDiasAtras(30));
    this.dataFim.set(this.isoHoje());
    this.provedor.set('');
    this.busca.set('');
    this.carregar(1);
  }

  trocarPagina(pagina: number) {
    this.carregar(pagina);
  }

  trocarPorPagina(quantidade: number) {
    this.porPagina.set(quantidade);
    this.carregar(1);
  }

  async exportarCsv() {
    this.exportando.set(true);
    try {
      const blob = await this.service.exportarCsv(this.filtros(1));
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'marcacoes-sem-cadastro.csv';
      link.click();
      URL.revokeObjectURL(url);
    } catch (error: any) {
      this.toast.error(error?.error?.error || 'Erro ao exportar o CSV');
    } finally {
      this.exportando.set(false);
    }
  }

  async abrirDetalhe(item: MarcacoesSemCadastroItem) {
    this.itemSelecionado.set(item);
    this.matriculaDestino.set(item.sugestao?.matricula || '');
    this.pontos.set([]);
    this.modalAberto.set(true);
    this.carregandoPontos.set(true);
    try {
      const resultado = await this.service.listarPontos(item.matricula, this.filtros(1));
      this.pontos.set(resultado.pontos);
    } catch (error: any) {
      this.toast.error(error?.error?.error || 'Erro ao carregar as marcações da matrícula');
    } finally {
      this.carregandoPontos.set(false);
    }
  }

  fecharDetalhe() {
    this.modalAberto.set(false);
    this.itemSelecionado.set(null);
    this.pontos.set([]);
    this.matriculaDestino.set('');
  }

  usarSugestao() {
    const sugestao = this.itemSelecionado()?.sugestao;
    if (sugestao) this.matriculaDestino.set(sugestao.matricula);
  }

  async reatribuir() {
    const item = this.itemSelecionado();
    if (!item) return;

    const destino = this.matriculaDestino().trim();
    if (!destino) {
      this.toast.warning('Informe a matrícula de destino');
      return;
    }
    if (destino === item.matricula) {
      this.toast.warning('A matrícula de destino deve ser diferente da origem');
      return;
    }

    const confirmado = window.confirm(
      `Reatribuir ${item.total} marcação(ões) da matrícula ${item.matricula} para ${destino}?\n\n` +
      'A ação altera os pontos no banco, fica registrada na auditoria e faz com que ' +
      'novas importações dessa matrícula também usem a matrícula de destino.'
    );
    if (!confirmado) return;

    this.reatribuindo.set(true);
    try {
      const resultado = await this.service.reatribuir({
        matriculaOrigem: item.matricula,
        matriculaDestino: destino,
        dataInicio: this.dataInicio(),
        dataFim: this.dataFim(),
        provedor: this.provedor() || undefined,
        usuario: this.auth._userName() || undefined,
      });
      this.toast.success(
        `${resultado.atualizadas} marcação(ões) reatribuída(s) para ${resultado.matriculaDestino}`
      );
      this.fecharDetalhe();
      await this.carregar(1);
    } catch (error: any) {
      this.toast.error(error?.error?.error || 'Erro ao reatribuir as marcações');
    } finally {
      this.reatribuindo.set(false);
    }
  }

  labelProvedor(provedor: string): string {
    if (provedor === 'exata') return 'ExataWeb';
    if (provedor === 'pontocertificado') return 'Ponto Certificado';
    return provedor || 'Desconhecido';
  }

  provedoresTexto(item: MarcacoesSemCadastroItem): string {
    return (item.provedores || []).map((item) => this.labelProvedor(item)).join(', ');
  }

  formatarDataHora(valor: string | null): string {
    if (!valor) return '—';
    const [data, hora = ''] = String(valor).split(' ');
    const [ano, mes, dia] = data.split('-');
    if (!ano || !mes || !dia) return valor;
    return `${dia}/${mes}/${ano}${hora ? ` ${hora.slice(0, 5)}` : ''}`;
  }

  private filtros(pagina: number) {
    return {
      dataInicio: this.dataInicio(),
      dataFim: this.dataFim(),
      provedor: this.provedor() || undefined,
      busca: this.busca().trim() || undefined,
      pagina,
      porPagina: this.porPagina(),
    };
  }

  private isoHoje(): string {
    return this.paraIso(new Date());
  }

  private isoDiasAtras(dias: number): string {
    const data = new Date();
    data.setDate(data.getDate() - dias);
    return this.paraIso(data);
  }

  private paraIso(data: Date): string {
    const dia = String(data.getDate()).padStart(2, '0');
    const mes = String(data.getMonth() + 1).padStart(2, '0');
    return `${data.getFullYear()}-${mes}-${dia}`;
  }
}
