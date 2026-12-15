// Local QA: sends a dummy link checker report through the real Mattermost
// client, using the credentials in config.local.json. Every page owner is
// faked as <owner email>, so the only DM goes to that person, and the room post
// goes to <room>. No Google access is needed.
// Usage: bun scripts/qa-dead-links.ts <room> <owner email>
import config from "../config";
import { MattermostService } from "../services/mattermost";
import { DeadLinksPayload, processDeadLinks } from "../services/deadLinks";

const [room, ownerEmail] = process.argv.slice(2);
if (!room || !ownerEmail) {
  console.error("Usage: bun scripts/qa-dead-links.ts <room> <owner email>");
  process.exit(1);
}

const mattermost = new MattermostService({
  ...config.mattermost,
  websocket_enabled: false,
});
await mattermost.initialize();

const payload: DeadLinksPayload = {
  room,
  run_url: "https://github.com/canonical/ubuntu.com/actions/runs/1",
  widespread_links: [
    { url: "https://ubuntu.com/18-04", result: "404 Not Found", page_count: 42 },
  ],
  pages: [
    {
      page_url: "https://ubuntu.com/dummy-a",
      copydoc_url: "https://docs.google.com/document/d/dummyA/edit",
      broken_links: [
        { url: "https://ubuntu.com/18-04", result: "404 Not Found" },
        { url: "https://example.com/gone", result: "Timeout" },
      ],
    },
    {
      page_url: "https://ubuntu.com/dummy-b",
      copydoc_url: "https://docs.google.com/document/d/dummyB/edit",
      broken_links: [{ url: "https://example.com/moved", result: "410 Gone" }],
    },
    {
      page_url: "https://ubuntu.com/dummy-unreadable",
      copydoc_url: "https://docs.google.com/document/d/dummyC/edit",
      broken_links: [{ url: "https://example.com/other", result: "500" }],
    },
  ],
};

const result = await processDeadLinks(
  payload,
  {
    getPageOwner: async (docId) => {
      if (docId === "dummyC") {
        throw new Error("no access");
      }
      return { email: ownerEmail };
    },
    isDocAccessError: () => true,
    findUserByEmail: (email) => mattermost.getUserByEmail(email),
    searchUsers: (term) => mattermost.searchUsers(term),
    sendDirectMessage: (userId, message) =>
      mattermost.sendDirectMessage(userId, message),
    sendToRoom: async (name, message) => {
      const channel = await mattermost.getChannelByName(name);
      await mattermost.sendMessageWithoutPreview(channel.id, message);
    },
  },
  { sendDirectMessages: true },
);
console.log(JSON.stringify(result, null, 2));
process.exit(0);
