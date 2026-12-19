export interface LearningTrack {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  chapters: number[]; // Chapter IDs in sequential order (20ª Edição USP)
}

export const LEARNING_TRACKS: LearningTrack[] = [
  {
    id: 'abordagem-inicial',
    name: 'Abordagem Inicial do Paciente Grave',
    description: 'Fundamentos da sala vermelha: via aérea, BLS/ACLS, choque, VM e monitorização',
    icon: '🚨',
    color: '#ef4444',
    chapters: [1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 14],
  },
  {
    id: 'cardiologia-emergencia',
    name: 'Cardiologia de Emergência',
    description: 'Da dor torácica ao IAM, arritmias graves, insuficiência cardíaca, SCAPE e emergências hipertensivas',
    icon: '❤️',
    color: '#f43f5e',
    chapters: [21, 22, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 47, 112, 113],
  },
  {
    id: 'pneumologia-emergencia',
    name: 'Pneumologia de Emergência',
    description: 'IRpA, DPOC exacerbado, asma grave, pneumonia, TEP, SCAPE e ventilação mecânica',
    icon: '🫁',
    color: '#38bdf8',
    chapters: [6, 7, 20, 23, 40, 41, 42, 43, 44, 45, 47, 111, 115],
  },
  {
    id: 'infectologia-sepse',
    name: 'Infectologia & Sepse',
    description: 'Choque séptico, meningites, infecções de pele graves, HIV, febre pediátrica e neutropenia febril',
    icon: '🦠',
    color: '#10b981',
    chapters: [9, 18, 42, 46, 48, 49, 50, 51, 52, 53, 57, 71, 91],
  },
  {
    id: 'trauma',
    name: 'Trauma & Emergências Cirúrgicas',
    description: 'Atendimento inicial ao politraumatizado, TCE, anestesia regional, TEG/ROTEM e procedimentos',
    icon: '🩹',
    color: '#f59e0b',
    chapters: [15, 63, 64, 65, 66, 67, 68, 69, 95, 115],
  },
  {
    id: 'terapia-intensiva',
    name: 'Cuidados Intensivos na UPA',
    description: 'Sedação e analgesia avançada, distúrbios acidobásicos, DVA, TEG/ROTEM, HIC e acessos vasculares',
    icon: '🏥',
    color: '#a855f7',
    chapters: [1, 2, 4, 7, 8, 10, 14, 62, 77, 81, 86, 95, 110, 114],
  },
];
