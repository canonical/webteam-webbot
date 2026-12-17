import { logger } from "../utils/logger";
import type { ChatCommand, ChatCommandContext } from "../services/chatCommands";
import { getControls, getSkillsService, reloadAgents } from "../services/agents";
import type { Person } from "../services/agents/jobs/service";

async function person(context: ChatCommandContext): Promise<Person> {
  const user = await context.mattermostService.getUser(context.userId);
  return { id: user.id, username: user.username, email: user.email || undefined };
}

async function answer(context: ChatCommandContext, message: string): Promise<void> {
  await context.mattermostService.sendMessage(
    context.channelId,
    message,
    context.post.root_id || context.post.id,
  );
}

function guarded(name: string, run: (context: ChatCommandContext) => Promise<string>) {
  return async (context: ChatCommandContext): Promise<void> => {
    try {
      await answer(context, await run(context));
    } catch (error) {
      logger.error(`${name} command failed`, error);
      await answer(context, `Something went wrong with \`!${name}\`.`);
    }
  };
}

const JOB = /^job-[a-z0-9]+-[a-f0-9]{6}$/;

// `!approve <job> [--include-protected]` commits, pushes and opens the
// draft PR a skill proposed. Only the person who asked can approve.
export const approveCommand: ChatCommand = {
  command: "approve",
  description: "Approve the change a skill proposed, and open its draft PR.",
  usage: "approve <job id> [--include-protected]",
  handler: guarded("approve", async (context) => {
    const skills = getSkillsService();
    if (!skills) return "Skills are not set up on this webbot.";
    const id = context.args.find((a) => JOB.test(a));
    if (!id) return "Usage: `!approve <job id> [--include-protected]`.";
    return skills.approve(id, await person(context), context.args.includes("--include-protected"));
  }),
};

export const rejectCommand: ChatCommand = {
  command: "reject",
  description: "Drop the change a skill proposed, or stop it while it runs.",
  usage: "reject <job id>",
  handler: guarded("reject", async (context) => {
    const skills = getSkillsService();
    if (!skills) return "Skills are not set up on this webbot.";
    const id = context.args.find((a) => JOB.test(a));
    if (!id) return "Usage: `!reject <job id>`.";
    return skills.reject(id, await person(context));
  }),
};

// `!agents [status|pause|resume|reload|skills]`. Anyone can pause: it's the
// kill switch, and should be easy to reach. Only admins can resume or
// reload.
export const agentsCommand: ChatCommand = {
  command: "agents",
  description: "Show what the review and skill agents are doing, or pause them.",
  usage: "agents [status|skills|pause|resume|reload]",
  handler: guarded("agents", async (context) => {
    const skills = getSkillsService();
    const controls = getControls();
    if (!controls) return "The agents are not set up on this webbot.";
    const action = (context.args[0] ?? "status").toLowerCase();
    const who = await person(context);
    const admins = skills?.config.admins ?? [];
    const isAdmin = admins.includes(who.username);

    if (action === "pause") {
      controls.pause(who.username);
      await controls.record(`⏸️ Agents paused by \`${who.username}\``);
      return "Paused. I won't start reviews or skills until an admin runs `!agents resume`. Jobs already running finish, and still wait for approval.";
    }
    if (action === "resume" || action === "reload") {
      if (!isAdmin) {
        return admins.length
          ? `Only ${admins.map((a) => `\`${a}\``).join(", ")} can ${action} the agents.`
          : `No admins are set (agents.admins), so nobody can ${action} the agents from chat.`;
      }
      if (action === "resume") {
        controls.resume();
        await controls.record(`▶️ Agents resumed by \`${who.username}\``);
        return "Resumed.";
      }
      return reloadAgents();
    }
    if (action === "skills") {
      const commands = skills?.commands() ?? [];
      return commands.length
        ? ["**Skills:**", ...commands.map((c) => `- \`!${c.usage}\`: ${c.description}`)].join("\n")
        : "No skills are loaded.";
    }
    return skills
      ? skills.status()
      : `**Agents:** ${controls.paused ? `paused by ${controls.pausedBy}` : "running"}. Spent today: $${controls.spentToday().toFixed(2)} of $${controls.budget.toFixed(2)}. Skills are off.`;
  }),
};

// A skill's own Mattermost command, e.g. `!ticket-pr WD-123`. Returns
// false when no skill has that command.
export async function runSkillCommand(
  name: string,
  context: ChatCommandContext,
): Promise<boolean> {
  const skills = getSkillsService();
  if (!skills || !skills.commands().some((c) => c.command === name)) return false;
  const rootId = context.post.root_id || context.post.id;
  try {
    const reply = await skills.fromMattermost(name, context.args, await person(context), {
      channelId: context.channelId,
      rootId,
    });
    if (reply) await answer(context, reply);
  } catch (error) {
    logger.error(`Skill command !${name} failed`, error);
    await answer(context, `Something went wrong with \`!${name}\`.`);
  }
  return true;
}
