<?php
// CLI inside the unique Compose project only. The volume starts from core install.
$root = '/var/www/html';
chdir($root);
if (!is_file('wp-config.php') || file_exists('.seeded')) exit(20);
$manifest = [];
foreach (['wp-admin','wp-includes'] as $dir) {
    $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS));
    foreach ($it as $file) {
        if ($file->isFile()) $manifest[$file->getPathname()] = hash_file('sha256', $file->getPathname());
    }
}
ksort($manifest, SORT_STRING);
$rows = [];
foreach ($manifest as $path=>$hash) $rows[] = [$path, $hash];
if (hash('sha256', json_encode($rows, JSON_UNESCAPED_SLASHES)) !== $fixtureConfig['coreSHA256']) exit(21);
foreach ($fixtureConfig['themes'] as $theme) {
    $archive = new ZipArchive();
    $path = '/tmp/' . $theme['slug'] . '.zip';
    if (hash_file('sha256', $path) !== $theme['sha256'] || $archive->open($path) !== true) exit(22);
    $target = 'wp-content/themes/' . $theme['slug'];
    if (is_dir($target) && !rename($target, '.shipped-' . $theme['slug'])) exit(23);
    if (!$archive->extractTo('wp-content/themes')) exit(24);
    $archive->close();
    unlink($path);
}
if (!is_dir('wp-content/mu-plugins/field-notes')) mkdir('wp-content/mu-plugins/field-notes', 0755, true);
foreach ($fixtureConfig['plugin'] as $name => $bytes) {
    $path = 'wp-content/mu-plugins/' . ($name === 'field-notes.php' ? '' : 'field-notes/') . $name;
    if (!file_put_contents($path, base64_decode($bytes))) exit(25);
}
$relative = trim($fixtureConfig['corePath'], '/');
if ($relative !== '') {
    $entries = array_diff(scandir('.'), ['.', '..']);
    if (!mkdir($relative)) exit(26);
    foreach ($entries as $name) {
        if (!rename($name, $relative . '/' . $name)) exit(27);
    }
    if ($fixtureConfig['homePath'] !== $fixtureConfig['corePath']) {
        file_put_contents('index.php', "<?php define('WP_USE_THEMES', true); require __DIR__ . '/" .
            $relative . "/wp-blog-header.php';");
    }
}
$home = $fixtureConfig['homePath'];
file_put_contents($root . $home . '.htaccess', "<IfModule mod_rewrite.c>\nRewriteEngine On\n" .
    "RewriteBase {$home}\nRewriteRule ^index\\.php$ - [L]\nRewriteCond %{REQUEST_FILENAME} !-f\n" .
    "RewriteCond %{REQUEST_FILENAME} !-d\nRewriteRule . {$home}index.php [L]\n</IfModule>\n");
touch('.seeded');
