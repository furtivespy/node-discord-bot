import Event from "../base/Event.js";
import EventTypes from "../base/EventTypes.js";
import { handleStarboardRemove } from "../modules/starboard.js";

class StarBoardRemove extends Event {
  constructor(client) {
    super(client, {
      name: "StarBoardRemove",
      eventType: EventTypes.MESSAGE_REACTION_REMOVE,
      qualifier: "⭐",
      description: "Remove some stars!",
      category: "Miscellaneous",
      usage: "React to message to add message to starboard",
      enabled: true,
      guildOnly: true,
      showHelp: true,
      permLevel: "Moderator",
    });
  }

  async run(reaction, _user, _level) {
    try {
      await handleStarboardRemove(this.client, reaction);
    } catch (e) {
      this.client.logger.log(e, "error");
    }
  }
}

export default StarBoardRemove;
