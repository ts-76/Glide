export interface AnnotationAnchor {
  url: string;
  x: number;
  y: number;
  viewportWidth: number;
  viewportHeight: number;
  source?: string;
  label?: string;
  kind?: 'source';
}

export interface InlineStyleReference {
  file: string;
  line: number;
  column: number;
  digest: string;
}

export interface InlineStyleFinding extends InlineStyleReference {
  element: string;
  preview: string;
}

export interface InlineStyleScan {
  items: InlineStyleFinding[];
  skipped: number;
  limited: boolean;
}

export type AnnotationViewport = Pick<AnnotationAnchor, 'url' | 'viewportWidth' | 'viewportHeight'>;

export type AnnotationStatus = 'draft' | 'queued' | 'running' | 'done' | 'needs_review' | 'applied';

export interface Annotation {
  id: string;
  text: string;
  anchor: AnnotationAnchor;
  status: AnnotationStatus;
  batchId?: string;
  message?: string;
  hasProposal?: boolean;
}

export interface AnnotationFileChange {
  file: string;
  expectedDigest: string;
  content: string;
}

export interface AnnotationResult {
  id: string;
  status: 'done' | 'needs_review';
  message: string;
}

export interface AnnotationBatch {
  id: string;
  createdAt: string;
  annotations: Annotation[];
  changes?: AnnotationFileChange[];
}
