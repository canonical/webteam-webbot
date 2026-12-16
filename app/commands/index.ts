import { ChatCommand } from "../services/chatCommands";
import { vanguardCommand } from "./vanguard";
import { colleagueCommand } from "./colleague";
import { reviewCommand } from "./review";

export const botCommands: ChatCommand[] = [
  vanguardCommand,
  colleagueCommand,
  reviewCommand,
];
