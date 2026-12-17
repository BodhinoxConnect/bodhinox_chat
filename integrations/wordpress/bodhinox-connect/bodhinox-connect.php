<?php
/**
 * Plugin Name: Bodhinox Connect for WooCommerce
 * Description: WhatsApp order updates and abandoned cart reminders for WooCommerce, through your Bodhinox Connect workspace.
 * Version: 1.0.0
 * Requires at least: 6.4
 * Requires PHP: 7.4
 * Requires Plugins: woocommerce
 * WC requires at least: 8.9
 * Author: Bodhinox
 * License: GPL-2.0-or-later
 * License URI: https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain: bodhinox-connect
 *
 * @package BodhinoxConnect
 */

defined( 'ABSPATH' ) || exit;

define( 'BODHINOX_CONNECT_VERSION', '1.0.0' );
define( 'BODHINOX_CONNECT_FILE', __FILE__ );

require_once __DIR__ . '/includes/class-bodhinox-connect-settings.php';
require_once __DIR__ . '/includes/class-bodhinox-connect-cart.php';

add_action(
	'before_woocommerce_init',
	static function () {
		if ( class_exists( '\Automattic\WooCommerce\Utilities\FeaturesUtil' ) ) {
			\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'custom_order_tables', BODHINOX_CONNECT_FILE, true );
			\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'cart_checkout_blocks', BODHINOX_CONNECT_FILE, true );
		}
	}
);

add_action(
	'plugins_loaded',
	static function () {
		if ( ! class_exists( 'WooCommerce' ) ) {
			return;
		}
		Bodhinox_Connect_Settings::init();
		Bodhinox_Connect_Cart::init();
	}
);
