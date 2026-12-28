import { REST, Routes } from "discord.js";
import { commandDefinitions } from "./commands.js";
import { config, validateBotConfig } from "./config.js";

validateBotConfig({ requireClientId: true });

const rest = new REST({ version: "10" }).setToken(config.discordToken);

try {
  if (config.discordGuildId) {
    await rest.put(
      Routes.applicationGuildCommands(config.discordClientId, config.discordGuildId),
      { body: commandDefinitions }
    );
    console.log(
      `Registered ${commandDefinitions.length} slash commands to guild ${config.discordGuildId}.`
    );
  } else {
    await rest.put(Routes.applicationCommands(config.discordClientId), {
      body: commandDefinitions,
    });
    console.log(
      `Registered ${commandDefinitions.length} slash commands globally (may take up to 1 hour to appear).`
    );
  }
} catch (err) {
  console.error("Failed to register slash commands:", err?.message ?? err);
  process.exitCode = 1;
}