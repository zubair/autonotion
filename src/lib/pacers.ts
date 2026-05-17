// Pacer wrappers are no-ops for now. The Workers SDK pacer handle requires
// the pacer to be declared and consumed from the same module path as the
// capability's execute body — a setter-based shim does not initialise the
// runtime pacer state. Rate limiting is small-volume enough at hackathon
// scale to skip. Re-introduce by inlining `worker.pacer(...)` declarations
// next to each external-API call site.

type Pacer = { wait: () => Promise<void> };

export function setExaPacer(_p: Pacer): void {}
export function setFirecrawlPacer(_p: Pacer): void {}
export function setAnthropicPacer(_p: Pacer): void {}
export function setGmailPacer(_p: Pacer): void {}

export async function waitExa(): Promise<void> {}
export async function waitFirecrawl(): Promise<void> {}
export async function waitAnthropic(): Promise<void> {}
export async function waitGmail(): Promise<void> {}
