/** Shared record shapes. These are the exact shapes the original Muse
 *  Space returned from its actions — the UI (client/src/App.tsx) and
 *  the Save Status Image canvas read these fields, so they are kept
 *  identical here. Dates are ISO strings; step dates are null when
 *  the step is not done. */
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
