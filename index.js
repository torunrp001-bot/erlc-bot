require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionsBitField,
  ActivityType
} = require('discord.js');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers
  ]
});

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'economy.json');
const JOBS_PATH = process.env.JOBS_PATH || path.join(__dirname, 'jobs.json');
const START_CASH = 500;
const STREAM_URL = process.env.STREAM_URL || 'https://www.twitch.tv/twojkanal';

const SHOP_ITEMS = [
  { id: 'kawa', name: 'Kawa na stacji', price: 25 },
  { id: 'naprawa', name: 'Zestaw naprawczy', price: 350 },
  { id: 'licencja', name: 'Licencja na broń (RP)', price: 2500 },
  { id: 'auto', name: 'Samochód startowy (RP)', price: 15000 }
];

function loadJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.error(`Błąd odczytu JSON (${filePath}):`, err.message);
    return fallback;
  }
}

function saveDb(db) {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmpPath, DB_PATH);
}

function getUser(db, userId) {
  if (!db[userId]) {
    db[userId] = { cash: START_CASH, bank: 0, jobCooldowns: {}, inventory: [] };
  }
  db[userId].jobCooldowns = db[userId].jobCooldowns || {};
  db[userId].inventory = db[userId].inventory || [];
  return db[userId];
}

function isAdmin(interaction) {
  const roleId = process.env.ADMIN_ROLE_ID;
  if (roleId && interaction.member?.roles?.cache?.has(roleId)) return true;
  return interaction.memberPermissions?.has(PermissionsBitField.Flags.ManageGuild);
}

function resolvePayGroup(member, config) {
  const memberRoles = member?.roles?.cache;
  const rolesConfig = Array.isArray(config?.roles) ? [...config.roles] : [];
  rolesConfig.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  // 1. Najpierw role zarobkowe — jeśli ma którąkolwiek, zasiłek nie przysługuje
  if (memberRoles) {
    for (const group of rolesConfig) {
      if (group.roleId && memberRoles.has(group.roleId)) {
        return { type: 'job', ...group };
      }
    }
  }

  // 2. Brak roli zarobkowej -> zasiłek (opcjonalnie tylko dla roli obywatela)
  const citizenRoleId = config?.citizenRoleId;
  if (citizenRoleId && (!memberRoles || !memberRoles.has(citizenRoleId))) {
    return null;
  }

  if (!config?.benefit) return null;
  return { id: 'obywatel', type: 'benefit', ...config.benefit };
}

// Status bota: liczba graczy na serwerze ER:LC
async function updateStatus() {
  if (!process.env.ERLC_SERVER_KEY) {
    console.error('Brak zmiennej ERLC_SERVER_KEY');
    return;
  }

  try {
    const res = await fetch('https://api.erlc.gg/v2/server', {
      headers: { 'server-key': process.env.ERLC_SERVER_KEY },
      signal: AbortSignal.timeout(10_000)
    });

    if (!res.ok) {
      console.error('Błąd API ERLC:', res.status, await res.text());
      return;
    }

    const data = await res.json();
    const gracze = data.CurrentPlayers ?? 0;
    const max = data.MaxPlayers ?? 60;

    client.user.setActivity(`👥 ${gracze}/${max} · ✅ ${max - gracze} WOLNYCH MIEJSC`, {
      type: ActivityType.Streaming,
      url: STREAM_URL
    });

    console.log(`Status zaktualizowany: ${gracze}/${max}`);
  } catch (err) {
    console.error('Błąd statusu:', err.message);
  }
}

const commands = [
  new SlashCommandBuilder()
    .setName('wyplata')
    .setDescription('Odbiera wypłatę za rolę lub zasiłek obywatelski'),

  new SlashCommandBuilder()
    .setName('saldo')
    .setDescription('Pokazuje stan konta')
    .addUserOption((o) => o.setName('gracz').setDescription('Opcjonalnie inny gracz')),

  new SlashCommandBuilder()
    .setName('wplac')
    .setDescription('Wpłać gotówkę do banku')
    .addIntegerOption((o) =>
      o.setName('kwota').setDescription('Ile wpłacić').setMinValue(1).setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('wyplac')
    .setDescription('Wypłać gotówkę z banku')
    .addIntegerOption((o) =>
      o.setName('kwota').setDescription('Ile wypłacić').setMinValue(1).setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('zaplac')
    .setDescription('Przelej gotówkę innemu graczowi')
    .addUserOption((o) => o.setName('gracz').setDescription('Komu przelać').setRequired(true))
    .addIntegerOption((o) =>
      o.setName('kwota').setDescription('Ile przelać').setMinValue(1).setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('sklep')
    .setDescription('Pokazuje przedmioty w sklepie'),

  new SlashCommandBuilder()
    .setName('kup')
    .setDescription('Kup przedmiot ze sklepu')
    .addStringOption((o) =>
      o
        .setName('przedmiot')
        .setDescription('ID przedmiotu z /sklep')
        .setRequired(true)
        .addChoices(...SHOP_ITEMS.map((i) => ({ name: `${i.name} ($${i.price})`, value: i.id })))
    ),

  new SlashCommandBuilder()
    .setName('dodaj-kase')
    .setDescription('[ADMIN] Dodaje gotówkę graczowi')
    .addUserOption((o) => o.setName('gracz').setDescription('Komu dodać').setRequired(true))
    .addIntegerOption((o) =>
      o.setName('kwota').setDescription('Ile dodać').setMinValue(1).setRequired(true)
    )
].map((c) => c.toJSON());

client.once(Events.ClientReady, async (c) => {
  console.log(`Bot jest online jako ${c.user.tag}`);
  console.log(`Ścieżka bazy ekonomii: ${DB_PATH}`);

  updateStatus();
  setInterval(updateStatus, 60_000); // co minutę

  try {
    const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);
    await rest.put(Routes.applicationCommands(c.user.id), { body: commands });
    console.log('Zarejestrowano komendy ekonomii i wypłat');
  } catch (err) {
    console.error('Błąd rejestracji komend:', err);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    const db = loadJson(DB_PATH, {});
    const cmd = interaction.commandName;

    if (cmd === 'wyplata') {
      const config = loadJson(JOBS_PATH, {});
      const group = resolvePayGroup(interaction.member, config);

      if (!group) {
        return interaction.reply({
          content: 'Nie masz uprawnienia do wypłaty ani zasiłku.',
          ephemeral: true
        });
      }

      const acc = getUser(db, interaction.user.id);
      const cooldownMs = (Number(group.cooldownSec) || 600) * 1000;
      const lastRun = acc.jobCooldowns[group.id] || 0;
      const left = cooldownMs - (Date.now() - lastRun);

      if (left > 0) {
        return interaction.reply({
          content: `Kolejna wypłata (**${group.name}**) za **${Math.ceil(left / 1000)} s**.`,
          ephemeral: true
        });
      }

      const min = Number(group.min) || 0;
      const max = Number(group.max) || min;
      const earn = Math.floor(Math.random() * (max - min + 1)) + min;

      acc.cash += earn;
      acc.jobCooldowns[group.id] = Date.now();
      saveDb(db);

      return interaction.reply(
        `Odebrałeś **${group.name}** i dostałeś **$${earn}** (widełki: $${min}–$${max}).`
      );
    }

    if (cmd === 'saldo') {
      const target = interaction.options.getUser('gracz') || interaction.user;
      const acc = getUser(db, target.id);
      saveDb(db);

      const embed = new EmbedBuilder()
        .setTitle(`Saldo: ${target.username}`)
        .setColor(0x2ecc71)
        .addFields(
          { name: 'Gotówka', value: `$${acc.cash}`, inline: true },
          { name: 'Bank', value: `$${acc.bank}`, inline: true },
          { name: 'Ekwipunek', value: acc.inventory.length ? acc.inventory.join(', ') : 'Pusty' }
        );
      return interaction.reply({ embeds: [embed] });
    }

    if (cmd === 'wplac') {
      const amount = interaction.options.getInteger('kwota');
      const acc = getUser(db, interaction.user.id);
      if (acc.cash < amount) {
        return interaction.reply({ content: 'Nie masz tyle gotówki.', ephemeral: true });
      }
      acc.cash -= amount;
      acc.bank += amount;
      saveDb(db);
      return interaction.reply(
        `Wpłacono **$${amount}** do banku. Gotówka: **$${acc.cash}**, Bank: **$${acc.bank}**.`
      );
    }

    if (cmd === 'wyplac') {
      const amount = interaction.options.getInteger('kwota');
      const acc = getUser(db, interaction.user.id);
      if (acc.bank < amount) {
        return interaction.reply({ content: 'Nie masz tyle w banku.', ephemeral: true });
      }
      acc.bank -= amount;
      acc.cash += amount;
      saveDb(db);
      return interaction.reply(
        `Wypłacono **$${amount}** z banku. Gotówka: **$${acc.cash}**, Bank: **$${acc.bank}**.`
      );
    }

    if (cmd === 'zaplac') {
      const target = interaction.options.getUser('gracz');
      const amount = interaction.options.getInteger('kwota');
      if (target.id === interaction.user.id) {
        return interaction.reply({ content: 'Nie możesz przelać pieniędzy sam sobie.', ephemeral: true });
      }
      const sender = getUser(db, interaction.user.id);
      if (sender.cash < amount) {
        return interaction.reply({ content: 'Nie masz tyle gotówki.', ephemeral: true });
      }
      const receiver = getUser(db, target.id);
      sender.cash -= amount;
      receiver.cash += amount;
      saveDb(db);
      return interaction.reply(`Przelano **$${amount}** do <@${target.id}>.`);
    }

    if (cmd === 'sklep') {
      const list = SHOP_ITEMS.map((i) => `• **${i.name}** (\`${i.id}\`) — **$${i.price}**`).join('\n');
      const embed = new EmbedBuilder()
        .setTitle('Sklep serwera')
        .setDescription(list)
        .setColor(0x2b6cb0);
      return interaction.reply({ embeds: [embed] });
    }

    if (cmd === 'kup') {
      const itemId = interaction.options.getString('przedmiot');
      const item = SHOP_ITEMS.find((i) => i.id === itemId);
      const acc = getUser(db, interaction.user.id);
      if (!item) {
        return interaction.reply({ content: 'Nie ma takiego przedmiotu.', ephemeral: true });
      }
      if (acc.cash < item.price) {
        return interaction.reply({
          content: `Brakuje gotówki. Potrzebujesz **$${item.price}**.`,
          ephemeral: true
        });
      }
      acc.cash -= item.price;
      acc.inventory.push(item.name);
      saveDb(db);
      return interaction.reply(`Kupiłeś **${item.name}** za **$${item.price}**!`);
    }

    if (cmd === 'dodaj-kase') {
      if (!isAdmin(interaction)) {
        return interaction.reply({ content: 'Brak uprawnień.', ephemeral: true });
      }
      const target = interaction.options.getUser('gracz');
      const amount = interaction.options.getInteger('kwota');
      const acc = getUser(db, target.id);
      acc.cash += amount;
      saveDb(db);
      return interaction.reply({ content: `Dodano **$${amount}** dla <@${target.id}>.`, ephemeral: true });
    }
  } catch (err) {
    console.error('Błąd obsługi komendy:', err);
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content: 'Wystąpił błąd podczas wykonywania komendy.', ephemeral: true }).catch(() => {});
    } else {
      await interaction.reply({ content: 'Wystąpił błąd podczas wykonywania komendy.', ephemeral: true }).catch(() => {});
    }
  }
});

client.login(process.env.TOKEN);