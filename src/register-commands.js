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
      `Berhasil mendaftarkan ${commandDefinitions.length} slash command ke guild ${config.discordGuildId}.`
    );
  } else {
    await rest.put(Routes.applicationCommands(config.discordClientId), {
      body: commandDefinitions,
    });
    console.log(
      `Berhasil mendaftarkan ${commandDefinitions.length} slash command secara global (bisa butuh hingga 1 jam untuk tampil).`
    );
  }
} catch (err) {
  console.error("Gagal mendaftarkan slash command:", err?.message ?? err);
  process.exitCode = 1;
}