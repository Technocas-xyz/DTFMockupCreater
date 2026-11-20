FROM node:20 AS builder

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM php:8.2-apache

# Enable Apache modules
RUN a2enmod rewrite headers

# PostgreSQL is shared by the suite; keep MySQL support only for emergency rollback.
RUN apt-get update && apt-get install -y libcurl4-openssl-dev libpq-dev libvips-tools && \
    docker-php-ext-install pdo pdo_mysql pdo_pgsql curl && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# Gang sheets are the largest upload: a 22x108" sheet at 300 DPI is 6600x32400 px.
RUN echo "post_max_size = 300M" >> /usr/local/etc/php/conf.d/uploads.ini && \
    echo "upload_max_filesize = 300M" >> /usr/local/etc/php/conf.d/uploads.ini && \
    echo "memory_limit = 512M" >> /usr/local/etc/php/conf.d/uploads.ini && \
    echo "max_execution_time = 300" >> /usr/local/etc/php/conf.d/uploads.ini

# Copy built React app to Apache document root
COPY --from=builder /app/dist/ /var/www/html/

# Copy PHP API files
COPY api/ /var/www/html/api/

# Copy public assets
COPY public/ /var/www/html/

# Ensure garment-data directory exists and is writable
RUN mkdir -p /var/www/html/api/garment-data && \
    chmod 777 /var/www/html/api/garment-data && \
    chown -R www-data:www-data /var/www/html/api/garment-data

# Apache config: serve index.html for SPA routes, allow PHP in /api
RUN echo '<Directory /var/www/html>\n\
    Options -Indexes +FollowSymLinks\n\
    AllowOverride All\n\
    Require all granted\n\
    DirectoryIndex index.html\n\
    FallbackResource /index.html\n\
</Directory>\n\
<Directory /var/www/html/api>\n\
    FallbackResource disabled\n\
    Options -Indexes\n\
    AllowOverride All\n\
    Require all granted\n\
</Directory>' > /etc/apache2/conf-available/app.conf && \
    a2enconf app

# The studio's own Nextcloud index (api/vault): outside the web root, on a volume.
RUN mkdir -p /var/lib/dtf-vault && chown www-data:www-data /var/lib/dtf-vault

# Set proper permissions
RUN chown -R www-data:www-data /var/www/html

EXPOSE 80
