// The A2A Agent Card. vercel.json serves it at /.well-known/agent-card.json.
import { handleAgentCard } from "@jeffch4n/satchel-sdk";

export const GET = (req: Request) => handleAgentCard(req, process.env.SATCHEL_URL);
export const HEAD = GET;
