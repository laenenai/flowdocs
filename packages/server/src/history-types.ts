import type {Actor} from './auth.js';

export type HistoryVersionSummary = {
  id: number;
  documentId: string;
  actor: Actor;
  actors: Actor[];
  summary: string;
  createdAt: string;
};

export type HistoryVersionDetail = HistoryVersionSummary & {
  markdown: string;
};
