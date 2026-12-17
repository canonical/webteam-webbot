import { ChatCommand } from "../services/chatCommands";
import { vanguardCommand } from "./vanguard";
import { colleagueCommand } from "./colleague";
import { reviewCommand } from "./review";
import { agentsCommand, approveCommand, rejectCommand } from "./jobs";

export { runSkillCommand } from "./jobs";

export const botCommands: ChatCommand[] = [
  vanguardCommand,
  colleagueCommand,
  reviewCommand,
  approveCommand,
  rejectCommand,
  agentsCommand,
];
