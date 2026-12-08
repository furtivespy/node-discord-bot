export default async function (ctx) {
  await ctx.run("wrapped", {
    subcommand: "preview",
    integers: { year: 2026 },
    isAdmin: true,
    seed({ client }) {
      const db = client.getDatabase("control-guild");
      db.setPersonName("u1", "Shane");
      db.insertChatMessages([
        {
          id: "m1",
          channel_id: "c1",
          author_id: "u1",
          author_name: "shane_nick",
          content: "Why is no one talking in here tonight?",
          created_at: Date.UTC(2026, 2, 14, 21, 0, 0),
          is_bot: 0,
        },
        {
          id: "m2",
          channel_id: "c1",
          author_id: "u1",
          author_name: "shane_nick",
          content: "Why isn't anyone talking right now?",
          created_at: Date.UTC(2026, 2, 14, 21, 5, 0),
          is_bot: 0,
        },
        {
          id: "m3",
          channel_id: "c1",
          author_id: "u1",
          author_name: "shane_nick",
          content: "Hey <@control-bot> let's play boardgames tonight!",
          created_at: Date.UTC(2026, 2, 14, 21, 10, 0),
          is_bot: 0,
        },
      ]);
      client.settings.set("control-guild", {
        wrapped_phrases: ["why is no one talking"],
      });
    },
    clientExtras: {
      geminiAI: {
        AI2: {
          models: {
            async generateContent(req) {
              if (req.config?.responseMimeType === "application/json") {
                return {
                  text: JSON.stringify({
                    topics: [{ title: "Boardgame Nights", summary: "Always asking for a game." }],
                  }),
                };
              }
              return { text: "What a year of quiet channels and boardgames, meatbags!" };
            },
          },
        },
      },
    },
  });
}
