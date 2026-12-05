/** Shared record shapes — identical to the original Muse Space
 *  actions' response shapes, so the UI needs no changes. */
export interface Application {
  id: number;
  appId: string;
  passportNo: string;
  applicantName: string;
  visaStatus: string;
  visaType: string;
  entries: string;
  validity: string;
  journeyDate: string;
  placesToVisit: string;
  ivacDelivery: string;
  lastStepInfo: string;
  step1At: string | null;
  step2At: string | null;
  step3At: string | null;
  step4At: string | null;
  completedSteps: number;
  fetchState: string;
  fetchMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecentSearch {
  id: number;
  appId: string;
  passportNo: string;
  applicantName: string;
  updatedAt: string;
}

/** Payload the worker posts back to /api/save-portal-result.
 *  Every field is optional except id/ok — a field the live pages
 *  did not show is simply left out, never guessed. */
export interface PortalResult {
  id: number;
  ok: boolean;
  visaStatus?: string;
  applicantName?: string;
  visaType?: string;
  entries?: string;
  validity?: string;
  journeyDate?: string;
  placesToVisit?: string;
  ivacDelivery?: string;
  lastStepInfo?: string;
  completedSteps?: number;
  step1Date?: string;
  step2Date?: string;
  step3Date?: string;
  step4Date?: string;
  message?: string;
}
