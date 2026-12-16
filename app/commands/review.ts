import { logger } from "../utils/logger";
import { ChatCommand, ChatCommandContext } from "../services/chatCommands";
import { getAgentsService } from "../services/agents";

// `!review <pull request URL> [preset or models] [effort=…]` reviews a pull
// request with several models and answers in the thread when it is done.
export const reviewCommand: ChatCommand = {
  command: "review",
  description: "Review a pull request with several models.",
  usage: "review <pull request URL> [quick|thorough|chain|<models>] [effort=low]",
  handler: async ({
    mattermostService,
    channelId,
    userId,
    args,
    post,
  }: ChatCommandContext): Promise<void> => {
    const rootId = post.root_id || post.id;
    const agents = getAgentsService();
    if (!agents) {
      await mattermostService.sendMessage(
        channelId,
        "Reviews are not set up on this webbot.",
        rootId,
      );
      return;
    }

    try {
      const user = await mattermostService.getUser(userId);
      const reply = await agents.requestFromMattermost(
        args.join(" "),
        user.username,
        { mattermostChannelId: channelId, mattermostRootId: rootId },
      );
      await mattermostService.sendMessage(channelId, reply, rootId);
    } catch (error) {
      logger.error("review command failed", error);
      await mattermostService.sendMessage(
        channelId,
        "Something went wrong starting the review.",
        rootId,
      );
    }
  },
};
