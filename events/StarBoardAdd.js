import Event from "../base/Event.js";
import EventTypes from "../base/EventTypes.js";
import { handleStarboardAdd } from "../modules/starboard.js";

class StarBoardAdd extends Event {
  constructor(client) {
    super(client, {
      name: "StarBoardAdd",
      eventType: EventTypes.MESSAGE_REACTION_ADD,
      qualifier: "⭐",
      description: "Add some stars!",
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
      await handleStarboardAdd(this.client, reaction);
    } catch (e) {
      this.client.logger.log(e, "error");
    }
  }
}

export default StarBoardAdd;
