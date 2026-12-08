import { inject, Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../../environments/environment';

export interface MarcacoesSemCadastroSugestao {
  matricula: string;
  nome: string | null;
  ativo: number;
  empresa: string | null;
  motivo: string;
}

export interface MarcacoesSemCadastroItem {
  matricula: string;
  nome_exata: string | null;
  cpf: string | null;
  pis: string | null;
  total: number;
  primeiro_ponto: string | null;
  ultimo_ponto: string | null;
  total_empresas: number;
  total_reps: number;
  provedores: string[];
  empresasistemas: number[];
  sugestao: MarcacoesSemCadastroSugestao | null;
}

export interface MarcacoesSemCadastroResultado {
  success: boolean;
  periodo: { dataInicio: string; dataFim: string };
  resumo: {
    total_matriculas: number;
    total_marcacoes: number;
    primeiro_ponto: string | null;
    ultimo_ponto: string | null;
    por_provedor: Record<string, number>;
  };
  itens: MarcacoesSemCadastroItem[];
  paginacao: {
    pagina: number;
    porPagina: number;
    total: number;
    totalPaginas: number;
  };
}

export interface MarcacaoSemCadastroPonto {
  id: number;
  matricula: string;
  empresasistema: number | null;
  reppid: number | null;
  nsr: number | null;
  data_marcacao: string;
  data_hora_coleta: string | null;
  cpf: string | null;
  pis: string | null;
  provedor: string | null;
  num_serie_relogio: string | null;
  status_exportacao: string | null;
}

export interface MarcacoesSemCadastroPontos {
  success: boolean;
  matricula: string;
  periodo: { dataInicio: string; dataFim: string };
  total: number;
  pontos: MarcacaoSemCadastroPonto[];
}

export interface FiltrosMarcacoesSemCadastro {
  dataInicio?: string;
  dataFim?: string;
  provedor?: string;
  empresasistema?: number | null;
  busca?: string;
  pagina?: number;
  porPagina?: number;
}

export interface ReatribuirMarcacoesSemCadastroOptions {
  matriculaOrigem: string;
  matriculaDestino: string;
  dataInicio?: string;
  dataFim?: string;
  provedor?: string;
  empresasistema?: number | null;
  usuario?: string;
}

export interface ReatribuirMarcacoesSemCadastroResultado {
  success: boolean;
  matriculaOrigem: string;
  matriculaDestino: string;
  destino: { matricula: string; nome: string | null; ativo: number; empresa: string | null };
  atualizadas: number;
}

@Injectable({ providedIn: 'root' })
export class MarcacoesSemCadastroService {
  private http = inject(HttpClient);
  private readonly apiUrl = `${environment.apiUrlBackend}/marcacoes/sem-cadastro`;

  async listar(filtros: FiltrosMarcacoesSemCadastro = {}): Promise<MarcacoesSemCadastroResultado> {
    return firstValueFrom(
      this.http.get<MarcacoesSemCadastroResultado>(this.apiUrl, {
        params: this.parametros(filtros),
      })
    );
  }

  async exportarCsv(filtros: FiltrosMarcacoesSemCadastro = {}): Promise<Blob> {
    return firstValueFrom(
      this.http.get(this.apiUrl, {
        params: { ...this.parametros(filtros), formato: 'csv' },
        responseType: 'blob',
      })
    );
  }

  async listarPontos(
    matricula: string,
    filtros: FiltrosMarcacoesSemCadastro = {}
  ): Promise<MarcacoesSemCadastroPontos> {
    return firstValueFrom(
      this.http.get<MarcacoesSemCadastroPontos>(`${this.apiUrl}/pontos`, {
        params: { ...this.parametros(filtros), matricula },
      })
    );
  }

  async reatribuir(
    options: ReatribuirMarcacoesSemCadastroOptions
  ): Promise<ReatribuirMarcacoesSemCadastroResultado> {
    return firstValueFrom(
      this.http.post<ReatribuirMarcacoesSemCadastroResultado>(`${this.apiUrl}/reatribuir`, options)
    );
  }

  private parametros(filtros: FiltrosMarcacoesSemCadastro): Record<string, string> {
    const params: Record<string, string> = {};
    if (filtros.dataInicio) params['dataInicio'] = filtros.dataInicio;
    if (filtros.dataFim) params['dataFim'] = filtros.dataFim;
    if (filtros.provedor) params['provedor'] = filtros.provedor;
    if (filtros.empresasistema) params['empresasistema'] = String(filtros.empresasistema);
    if (filtros.busca) params['busca'] = filtros.busca;
    if (filtros.pagina) params['pagina'] = String(filtros.pagina);
    if (filtros.porPagina) params['porPagina'] = String(filtros.porPagina);
    return params;
  }
}
